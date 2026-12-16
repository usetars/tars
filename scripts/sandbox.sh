#!/bin/bash
# Lance la NOUVELLE Tars en bac à sable, à côté de l'app de prod.
#
# Isolation :
#   - HOME pointé sur ~/Tars-sandbox  → ~/.tars (agents, settings, token),
#     ~/.claude (mémoire, MCP, hooks) et ~/Library/Application Support/Tars
#     (localStorage, fenêtres) sont des copies de test, jamais les vrais.
#   - API sur le port 31499              → aucun conflit avec la prod (31415).
#   - Les hooks suivent CLAUDE_MGR_API_URL, que Tars injecte depuis
#     DOROTHY_API_PORT : un agent du bac poste donc bien sur 31499. Ils
#     codaient 31415 en dur, et la promesse ci-dessous etait fausse.
#
# La prod qui tourne n'est ni vue, ni touchée. Le bac à sable est PERSISTANT
# entre les lancements (settings/agents de test conservés) :
#   rm -rf ~/Tars-sandbox   pour repartir de zéro.
#
# Claude's sign-in is not shared: sign in once in the sandbox; it is kept in
# the sandbox's ~/.claude/.credentials.json, never in a keychain.

set -e

SANDBOX="$HOME/Tars-sandbox"
# La build de test, que npm run electron:pack nomme "Tars Sandbox", avec son
# propre identifiant et sa propre icone : une copie de test ne passe jamais pour
# la vraie Tars dans le Dock (point 13 du plan, 19/10).
APP="${1:-$(dirname "$0")/../release/mac-arm64/Tars Sandbox.app}"
# L'executable porte le nom de l'app : "Tars Sandbox", ou "Tars" pour une release passee en argument.
BIN="$APP/Contents/MacOS/$(basename "$APP" .app)"

if [ ! -x "$BIN" ]; then
  echo "App introuvable: $APP"
  echo "Construis-la d'abord (npm run build:renderer puis npm run electron:pack) ou passe le chemin: scripts/sandbox.sh \"/chemin/Tars Sandbox.app\""
  exit 1
fi

refuse() { echo "Refused: $1 The app was not started."; exit 1; }
# Before anything is touched, on every system: a sandbox that is a link could be
# your own home, with your agents, your profiles and your keychains in it.
[ ! -L "$SANDBOX" ] || refuse "$SANDBOX is a link, and the sandbox must be a folder of its own."

mkdir -p "$SANDBOX"
echo "Sandbox HOME : $SANDBOX"
echo "API port     : 31499 (prod intacte sur 31415)"
echo "App          : $APP"

# No keychain in the sandbox (macOS only). It had one of its own, which this
# script unlocked once, at the launch. Nothing unlocked it again: locked while the
# app runs (a restart of macOS's securityd would do it: not proven), it makes any
# read by a process of the sandbox open a password window. So this script runs no
# security command at all, and what runs in the sandbox is kept away from the
# keychain:
#  - `security` is a stand-in, first on the PATH of the app and of its login
#    shells, that finds nothing and stores nothing. The claude CLI then keeps its
#    sign-in in ~/.claude/.credentials.json (0600), as it does on Linux;
#  - gh calls /usr/bin/security by its full path: it runs where that cannot be
#    started, and keeps its token in its own file;
#  - git does not read Apple's configuration, which names the keychain helper;
#  - Electron seals with a fixed key (--use-mock-keychain).
# With no keychain there, a read that still reaches macOS is answered "not found",
# without a window.
APP_ENV=()
APP_FLAGS=()
if [ "$(uname)" = Darwin ]; then
  SANDBOX_REAL="$(cd "$SANDBOX" && pwd -P)"
  NO_KEYCHAIN="$SANDBOX/.no-keychain"
  # Never through a link: what is moved and written below must be the sandbox's.
  for d in Library Library/Keychains Library/Preferences Library/Keychains-set-aside .no-keychain; do
    [ -e "$SANDBOX/$d" ] || [ -L "$SANDBOX/$d" ] || continue
    [ "$(cd "$SANDBOX/$d" 2>/dev/null && pwd -P)" = "$SANDBOX_REAL/$d" ] || refuse "$SANDBOX/$d is a link, or not a folder."
  done
  # bash reads the first of these that exists, and only that one.
  BASH_PROFILE="$SANDBOX/.bash_profile"
  for f in .bash_profile .bash_login .profile; do
    if [ -e "$SANDBOX/$f" ] || [ -L "$SANDBOX/$f" ]; then BASH_PROFILE="$SANDBOX/$f"; break; fi
  done
  for f in "$BASH_PROFILE" "$BASH_PROFILE.new" "$SANDBOX/.zprofile" "$SANDBOX/.zprofile.new" "$NO_KEYCHAIN/security"; do
    [ ! -L "$f" ] || refuse "$f is a link."
  done

  # The keychain of an earlier launch, and the list that makes it the default:
  # nothing unlocks it any more. Set aside, not deleted.
  ASIDE="$SANDBOX/Library/Keychains-set-aside/$(date +%Y%m%d-%H%M%S)-$$"
  for f in "$SANDBOX"/Library/Keychains/*.keychain "$SANDBOX"/Library/Keychains/*.keychain-db "$SANDBOX/Library/Preferences/com.apple.security.plist"; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    mkdir -p "$ASIDE"
    chmod 700 "$ASIDE"
    mv "$f" "$ASIDE/"
    echo "Set aside    : $f"
  done

  # A folder of its own, outside ~/.tars, where Tars writes.
  mkdir -p "$NO_KEYCHAIN"
  cat > "$NO_KEYCHAIN/security" <<'STAND_IN'
#!/bin/bash
# Tars Sandbox's stand-in for macOS's security, written by scripts/sandbox.sh at
# each launch: there is no keychain here. It answers in security's own words, with
# its exit codes, and never says a write succeeded: the claude CLI keeps its sign-in
# in its own file only when the keychain refuses it.
case "$1" in
  find-*|delete-*)
    echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2
    exit 44 ;;
  -i) cat > /dev/null ;; # commands on stdin, secrets among them: read, never repeated
esac
echo "security: A default keychain could not be found. (Tars Sandbox has no keychain.)" >&2
exit 1
STAND_IN
  chmod 755 "$NO_KEYCHAIN/security"

  # gh, when there is one.
  rm -f "$NO_KEYCHAIN/gh"
  for GH in "$(command -v gh || true)" /opt/homebrew/bin/gh /usr/local/bin/gh; do
    [ -n "$GH" ] && [ -x "$GH" ] || continue
    {
      echo '#!/bin/bash'
      echo '# Written by scripts/sandbox.sh: gh, unable to start the security it calls by its full path.'
      printf 'exec sandbox-exec -p %q %q "$@"\n' '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))' "$GH"
    } > "$NO_KEYCHAIN/gh"
    chmod 755 "$NO_KEYCHAIN/gh"
    break
  done

  # macOS's /etc/profile and /etc/zprofile put /usr/bin back in front of the PATH a
  # login shell is given, and each terminal in Tars is one: put the folder in front
  # again after them. At the top of the sandbox's own profiles, for what they run
  # themselves, and at the end, for what they did to the PATH. A profile may hold a
  # secret: it keeps its mode, and is private while it is written.
  MARK='# Tars Sandbox: no keychain (scripts/sandbox.sh)'
  FRONT="export PATH=\"\$HOME/.no-keychain:\$PATH\" $MARK"
  for f in "$BASH_PROFILE" "$SANDBOX/.zprofile"; do
    KEPT=""
    if [ -f "$f" ]; then KEPT="$(grep -vF "$MARK" "$f" || true)"; fi
    MODE=600
    if [ -f "$f" ]; then MODE="$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"; fi # Linux, then macOS
    rm -f "$f.new"
    (umask 077; { echo "$FRONT"; [ -z "$KEPT" ] || printf '%s\n%s\n' "$KEPT" "$FRONT"; } > "$f.new")
    chmod "$MODE" "$f.new"
    mv -f "$f.new" "$f"
  done

  APP_ENV=(PATH="$NO_KEYCHAIN:$PATH" GIT_CONFIG_NOSYSTEM=1)
  APP_FLAGS=(--use-mock-keychain)

  # Asked of the shells themselves, before anything starts: `command -v` runs nothing.
  # Interactive, as a terminal's are, so that .zshrc is read too, and in a session of
  # their own: an interactive shell takes hold of the terminal it finds.
  for sh in /bin/bash /bin/zsh "${SHELL:-/bin/zsh}"; do
    [ -x "$sh" ] || continue
    FOUND="$(env HOME="$SANDBOX" CFFIXED_USER_HOME="$SANDBOX" "${APP_ENV[@]}" \
      perl -MPOSIX -e 'POSIX::setsid(); exec { $ARGV[0] } @ARGV' "$sh" -ilc 'command -v security' < /dev/null 2>/dev/null | tail -1 || true)"
    [ "$FOUND" = "$NO_KEYCHAIN/security" ] || refuse "a terminal ($sh) in the sandbox finds ${FOUND:-no security}, not $NO_KEYCHAIN/security: look at its profiles in $SANDBOX."
  done
fi

LOG="$SANDBOX/tars.log"
# HOME ne suffit pas sur macOS : Electron trouve le dossier personnel, et donc
# son profil (~/Library/Application Support), par le systeme et non par HOME.
# Sans CFFIXED_USER_HOME, le bac a sable ouvrait le profil de la Tars vivante
# et app.getPath('home') repondait le vrai dossier (mesure le 16/09).
env HOME="$SANDBOX" CFFIXED_USER_HOME="$SANDBOX" DOROTHY_API_PORT=31499 "${APP_ENV[@]}" \
  nohup "$BIN" "${APP_FLAGS[@]}" "$@" > "$LOG" 2>&1 &
disown
echo "PID $! — les deux Tars tournent en parallèle. Logs: $LOG"
