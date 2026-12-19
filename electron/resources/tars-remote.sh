#!/usr/bin/env bash
# tars-remote: what Tars installs on a remote Linux host to run an agent's CLI there (2.0.7, item 14;
# electron/core/remote-launch.ts builds every command that calls it). Installed at ~/.tars-remote/bin/tars-remote,
# with Tars's hook scripts beside it, again before each launch. It needs bash, tmux 3.0 or newer, base64, sed and
# coreutils on the host.
#
#   tars-remote version                             prints the version Tars installed
#   tars-remote env <id>                            stdin -> ~/.tars-remote/agents/<id>/env (0600): the CLI's environment
#   tars-remote start <id> <folder> <b64> <port>    ends the agent's tmux session if one is left, then starts one running
#                                                   the command (base64 of a POSIX command line) in <folder>, its
#                                                   environment sourced from the env file, which is then deleted, and
#                                                   Tars's API at 127.0.0.1:<port>, the tunnel's end on this host
#   tars-remote attach <id> <port>                  replays the agent's spool in order through the tunnel's port, then
#                                                   attaches to its tmux session (exit 6 when there is none)
#   tars-remote has <id>                            exit 0 when the agent's tmux session runs
#   tars-remote stop <id>                           ends the agent's tmux session (its CLI and what runs under it), its
#                                                   token and its spool
#   tars-remote project <key> <folder> <branch> origin <url>
#   tars-remote project <key> <folder> <branch> bundle
#                                                   makes the project's bare repository under ~/.tars-remote/projects
#                                                   from the host's own clone of <url>, or from a bundle on stdin,
#                                                   then the agent's worktree of it at <folder> on <branch>
#   tars-remote transcript <id> <dir> <uuid>        prints the last 262144 bytes of the agent's Claude Code transcript
#                                                   (~/.claude/projects/<dir>/<uuid>.jsonl); exit 1 when there is none
#   tars-remote has-transcript <id> <dir> <uuid>    exit 0 when the agent's transcript is on this host
#
# The agent's session survives a dropped connection: tmux keeps it, and `attach` reaches it again.
set -u
VERSION=5
ROOT="$HOME/.tars-remote"

die() { printf 'tars-remote: %s\n' "$1" >&2; exit "${2:-2}"; }
valid_id() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,63}$ ]] || die "not an agent id: $1"; }
is_port() { [[ "$1" =~ ^[0-9]{4,5}$ ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]; }
session() { printf 'tars-%s' "$1"; }
is_project_key() { [[ "$1" =~ ^p-[0-9a-f]{16}$ ]]; }
is_transcript_dir() { [[ "$1" =~ ^[A-Za-z0-9-]{1,220}$ ]]; }
is_session_id() { [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; }
is_plain_path() {
  local p="$1" seg rest
  [[ "$p" == /* ]] || return 1
  p="${p%/}"
  [ -n "$p" ] || return 0
  [[ "$p" != *//* ]] || return 1
  rest="${p#/}"
  local IFS='/'
  for seg in $rest; do
    [ -n "$seg" ] || return 1
    [[ "$seg" =~ ^[A-Za-z0-9._+@-]+$ ]] || return 1
    case "$seg" in .|..) return 1 ;; esac
  done
  return 0
}
is_branch() {
  local b="$1" seg
  [[ "$b" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$ ]] || return 1
  [[ "$b" != *..* && "$b" != *//* && "$b" != *'@{'* && "$b" != */ && "$b" != *. && "$b" != *.lock ]] || return 1
  local IFS='/'
  for seg in $b; do
    [[ -n "$seg" && "$seg" != .* && "$seg" != *.lock ]] || return 1
  done
  return 0
}
is_origin() {
  local u="$1" scheme rest auth
  [ -n "$u" ] || return 1
  [[ "$u" != -* ]] || return 1
  [[ "$u" != *[[:space:]]* ]] || return 1
  case "$u" in *['"$`;|&<>()\\']*) return 1 ;; esac
  case "$u" in
    *://*)
      scheme="${u%%://*}"
      rest="${u#*://}"
      [ -n "$rest" ] || return 1
      auth="${rest%%/*}"
      case "$scheme" in
        https|http|git) case "$auth" in *@*) return 1 ;; esac ;;
        ssh) case "$auth" in *:*@*) return 1 ;; esac ;;
        *) return 1 ;;
      esac
      ;;
    /*) is_plain_path "$u" || return 1 ;;
    *@*:*) case "${u%%:*}" in *@*) ;; *) return 1 ;; esac ;;
    *) return 1 ;;
  esac
  return 0
}

cmd="${1:-}"
shift || true
case "$cmd" in
  version)
    printf '%s\n' "$VERSION"
    ;;
  env)
    valid_id "${1:-}"
    umask 077
    mkdir -p "$ROOT/agents/$1"
    cat > "$ROOT/agents/$1/env"
    ;;
  start)
    valid_id "${1:-}"
    [ $# -eq 4 ] || die 'usage: tars-remote start <id> <folder> <base64 command> <port>'
    # A launch that cannot start leaves no environment behind (it holds the agent's token), nor an old token or spool.
    forget() { rm -f "$ROOT/agents/$1/env" "$ROOT/agents/$1/token" "$ROOT/agents/$1/spool.jsonl" "$ROOT/agents/$1/spool.tmp"; }
    is_port "$4" || { forget "$1"; die "not a port for the tunnel: $4"; }
    command -v tmux >/dev/null || { forget "$1"; die 'tmux is not installed on this host' 3; }
    # Before 3.0, tmux runs new-session's arguments as one line through sh -c (the Audit's L3 on #600): refused.
    found=$(tmux -V 2>/dev/null)
    major=$(printf '%s' "$found" | sed -n 's/^tmux [^0-9]*\([0-9][0-9]*\)\..*/\1/p')
    if [ -z "$major" ] || [ "$major" -lt 3 ]; then
      forget "$1"
      die "tmux 3.0 or newer is needed on this host to run the agent's CLI; this one says: ${found:-nothing}" 3
    fi
    [ -d "$2" ] || { forget "$1"; die "no such folder on this host: $2" 4; }
    # A launch is a new CLI: a session of the agent's left on the host (a launch Tars no longer holds) ends first.
    rm -f "$ROOT/agents/$1/token" "$ROOT/agents/$1/spool.jsonl" "$ROOT/agents/$1/spool.tmp"
    tmux kill-session -t "$(session "$1")" 2>/dev/null || true
    exec tmux new-session -s "$(session "$1")" -c "$2" "$ROOT/bin/tars-remote" session "$1" "$2" "$3" "$4" \; set-option status off
    ;;
  attach)
    valid_id "${1:-}"
    is_port "${2:-}" || die "not a port for the tunnel: ${2:-}"
    tmux has-session -t "$(session "$1")" 2>/dev/null || die "no session of this agent on this host" 6
    # The hooks' posts that could not reach Tars while the link was down (hooks/tars-hook.sh): replayed in order,
    # before the terminal is attached again. A post the tunnel still cannot deliver stays for the next attach; one
    # Tars answered, whatever its code, is done with.
    dir="$ROOT/agents/$1"
    spool="$dir/spool.jsonl"
    if [ -s "$spool" ] && [ -f "$dir/token" ]; then
      tok=$(cat "$dir/token")
      rest="$dir/spool.tmp"
      : > "$rest"
      while IFS= read -r line; do
        p=$(printf '%s' "$line" | jq -r '.path // empty' 2>/dev/null)
        case "$p" in
          /api/hooks/*)
            code=$(printf '%s' "$line" | jq -c '.body' 2>/dev/null | curl -s -o /dev/null -w '%{http_code}' --max-time 3 \
              -X POST "http://127.0.0.1:$2$p" -H "Authorization: Bearer $tok" -H "Content-Type: application/json" -d @- 2>/dev/null)
            case "$code" in
              2[0-9][0-9]) ;;
              000|'') printf '%s\n' "$line" >> "$rest" ;;
              *) ;;
            esac
            ;;
        esac
      done < "$spool"
      if [ -s "$rest" ]; then mv -f "$rest" "$spool"; else rm -f "$rest" "$spool"; fi
    fi
    exec tmux attach-session -t "$(session "$1")"
    ;;
  transcript)
    valid_id "${1:-}"
    is_transcript_dir "${2:-}" || die "not a transcript folder: ${2:-}"
    is_session_id "${3:-}" || die "not a session id: ${3:-}"
    f="$HOME/.claude/projects/$2/$3.jsonl"
    [ -f "$f" ] || exit 1
    tail -c 262144 -- "$f"
    ;;
  has-transcript)
    valid_id "${1:-}"
    is_transcript_dir "${2:-}" || die "not a transcript folder: ${2:-}"
    is_session_id "${3:-}" || die "not a session id: ${3:-}"
    [ -f "$HOME/.claude/projects/$2/$3.jsonl" ]
    ;;
  session)
    # Inside tmux: the environment Tars sent, then Tars's address at the tunnel's end (never the file's), the MCP file
    # with that port, then the command; the environment file goes before it runs.
    valid_id "${1:-}"
    is_port "${4:-}" || die "not a port for the tunnel: ${4:-}"
    export TARS_REMOTE_AGENT_DIR="$ROOT/agents/$1"
    envfile="$TARS_REMOTE_AGENT_DIR/env"
    if [ -f "$envfile" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$envfile"
      set +a
      rm -f "$envfile"
    fi
    if [ -n "${CLAUDE_MGR_API_TOKEN:-}" ]; then
      (umask 077 && printf '%s' "$CLAUDE_MGR_API_TOKEN" > "$TARS_REMOTE_AGENT_DIR/token") \
        || die 'the token file could not be written'
    fi
    export CLAUDE_MGR_API_URL="http://127.0.0.1:$4"
    # The hooks' port is the tunnel's, sshd's for as long as the agent's token lives: its listener answers nothing
    # without a token, so they send theirs without asking it first (hooks/tars-hook.sh).
    export TARS_API_TUNNEL=1
    if [ -f "$TARS_REMOTE_AGENT_DIR/mcp.tmpl" ]; then
      (umask 077 && sed "s/{{TARS_PORT}}/$4/g" "$TARS_REMOTE_AGENT_DIR/mcp.tmpl" > "$TARS_REMOTE_AGENT_DIR/mcp.json") \
        || die 'the MCP file could not be written'
    fi
    cd "$2" || die "no such folder on this host: $2" 4
    line=$(printf '%s' "$3" | base64 -d) || die 'the command could not be read'
    exec bash -lc "cd $(printf '%q' "$2") && exec $line"
    ;;
  has)
    valid_id "${1:-}"
    tmux has-session -t "$(session "$1")" 2>/dev/null
    ;;
  stop)
    valid_id "${1:-}"
    tmux kill-session -t "$(session "$1")" 2>/dev/null || true
    rm -f "$ROOT/agents/$1/env" "$ROOT/agents/$1/token" "$ROOT/agents/$1/spool.jsonl" "$ROOT/agents/$1/spool.tmp"
    ;;
  project)
    [ $# -eq 4 ] || [ $# -eq 5 ] || die 'usage: tars-remote project <key> <folder> <branch> origin <url> | bundle'
    key="$1"; folder="$2"; branch="$3"; source="$4"
    is_project_key "$key" || die "not a project key: $key"
    is_plain_path "$folder" || die "not a folder on this host: $folder"
    is_branch "$branch" || die "not a branch name for the agent's worktree: $branch"
    case "$source" in
      origin)
        [ $# -eq 5 ] || die 'usage: tars-remote project <key> <folder> <branch> origin <url>'
        is_origin "$5" || die "not an origin this host can clone: $5"
        ;;
      bundle) [ $# -eq 4 ] || die 'usage: tars-remote project <key> <folder> <branch> bundle' ;;
      *) die "not a source for the project: $source" ;;
    esac
    umask 077
    mkdir -p "$ROOT/projects/$key" || die "the project's folder could not be made on this host"
    repo="$ROOT/projects/$key/repo.git"
    if [ ! -d "$repo" ]; then
      tmp="$ROOT/projects/$key/repo.git.tars-new"
      rm -rf -- "$tmp"
      if [ "$source" = origin ]; then
        git clone --bare -- "$5" "$tmp" || { rm -rf -- "$tmp"; die "this host could not clone the project's origin: $5"; }
      else
        seed="$ROOT/projects/$key/seed.bundle"
        cat > "$seed" || { rm -f "$seed"; die 'the project bundle could not be read from stdin'; }
        git clone --bare -- "$seed" "$tmp" || { rm -rf -- "$tmp"; rm -f "$seed"; die 'the project bundle could not be cloned on this host'; }
        rm -f "$seed"
        git -C "$tmp" remote get-url origin >/dev/null 2>&1 && git -C "$tmp" remote remove origin
        if ! git -C "$tmp" rev-parse --verify -q HEAD >/dev/null 2>&1; then
          first=$(git -C "$tmp" for-each-ref --format='%(refname:short)' refs/heads | head -n 1)
          [ -n "$first" ] && git -C "$tmp" symbolic-ref HEAD "refs/heads/$first"
        fi
      fi
      mv "$tmp" "$repo" || die "the project's repository could not be placed at $repo"
    fi
    worktree_here() {
      local common
      common=$(git -C "$folder" rev-parse --git-common-dir 2>/dev/null) || return 1
      case "$common" in
        /*) ;;
        *) common=$(cd "$folder" && cd "$common" 2>/dev/null && pwd -P) || return 1 ;;
      esac
      [ "$(cd "$common" 2>/dev/null && pwd -P)" = "$(cd "$repo" 2>/dev/null && pwd -P)" ]
    }
    if [ -d "$folder" ]; then
      worktree_here && exit 0
      [ -z "$(ls -A "$folder" 2>/dev/null)" ] || die "the folder already exists on this host and is not this project's worktree: $folder"
      rmdir "$folder" || die "the folder could not be prepared for the agent's worktree: $folder"
    fi
    mkdir -p "$(dirname "$folder")" || die "the folder's parent could not be made on this host: $folder"
    if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
      git -C "$repo" worktree add -- "$folder" "$branch" || die "the agent's worktree could not be made at $folder"
    else
      git -C "$repo" worktree add -b "$branch" -- "$folder" HEAD || die "the agent's worktree could not be made at $folder"
    fi
    ;;
  *)
    die 'usage: tars-remote version | env <id> | start <id> <folder> <b64> <port> | attach <id> <port> | has <id> | stop <id> | project <key> <folder> <branch> origin <url> | bundle | transcript <id> <dir> <uuid> | has-transcript <id> <dir> <uuid>'
    ;;
esac
