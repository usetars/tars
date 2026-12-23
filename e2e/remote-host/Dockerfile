# A remote Linux host for the e2e of agents that run elsewhere (2.0.7): sshd with key auth only, tmux, git, bash,
# curl, jq and node (the stand-in CLIs are node scripts). Never a real remote machine: the spec starts it on this
# computer's loopback and removes it after.
#
# Built from the official node:22.14.0-bookworm image (buildpack-deps, so git, curl, bash and a C toolchain are
# already there) and from official GitHub sources only, so the build needs no package mirror: the pc-run VM's proxy
# does not reach Alpine's CDN or Debian's. tmux and OpenSSH are compiled from their release archives; jq is the
# official static binary of its release.
FROM node:22.14.0-bookworm

# jq: the official static binary of jq 1.7.1.
RUN set -eux \
 && curl -fsSL -o /usr/local/bin/jq https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-linux-amd64 \
 && chmod 755 /usr/local/bin/jq \
 && jq --version

# tmux 3.1c: the official release tarball (its cmd-parse.c is pre-generated, so the build needs no yacc, which
# the base image does not have), built against the libevent and ncurses of the base image.
RUN set -eux \
 && cd /tmp \
 && curl -fsSL -o tmux.tar.gz https://github.com/tmux/tmux/releases/download/3.1c/tmux-3.1c.tar.gz \
 && tar xzf tmux.tar.gz \
 && cd tmux-3.1c \
 && ./configure --prefix=/usr/local \
 && make -j"$(nproc)" \
 && make install \
 && cd / \
 && rm -rf /tmp/tmux.tar.gz /tmp/tmux-3.1c \
 && tmux -V

# OpenSSH 9.9p1: the official portable repository at tag V_9_9_P1 (its configure is shipped), sshd, sshd-session
# (which OpenSSH 9.8 split out of sshd), ssh-keygen and sftp-server only, for key auth and the tunnel's remote
# forwarding. Its default sshd_config is installed with the Include of sshd_config.d first.
RUN set -eux \
 && cd /tmp \
 && curl -fsSL -o openssh.tar.gz https://github.com/openssh/openssh-portable/archive/refs/tags/V_9_9_P1.tar.gz \
 && tar xzf openssh.tar.gz \
 && cd openssh-portable-V_9_9_P1 \
 && ./configure --prefix=/usr --sysconfdir=/etc/ssh --with-privsep-path=/var/empty --with-privsep-user=sshd --with-pid-dir=/run/sshd \
    --with-default-path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
 && make -j"$(nproc)" sshd sshd-session ssh-keygen sftp-server \
 && install -m 0755 sshd ssh-keygen /usr/sbin/ \
 && install -d /usr/libexec \
 && install -m 0755 sshd-session sftp-server /usr/libexec/ \
 && install -m 0644 sshd_config /etc/ssh/sshd_config \
 && cd / \
 && rm -rf /tmp/openssh.tar.gz /tmp/openssh-portable-V_9_9_P1 \
 && mkdir -p /var/empty /run/sshd /etc/ssh/sshd_config.d \
 && useradd --system --no-create-home --home-dir /var/empty --shell /usr/sbin/nologin sshd \
 && ssh-keygen -A \
 && useradd --create-home --shell /bin/bash agent \
 && passwd -d agent \
 && mkdir -p /home/agent/.ssh \
 && chmod 700 /home/agent/.ssh \
 && chown -R agent:agent /home/agent \
 && printf '%s\n' \
    'PasswordAuthentication no' \
    'KbdInteractiveAuthentication no' \
    'PubkeyAuthentication yes' \
    'PermitRootLogin no' \
    'AllowTcpForwarding remote' \
    'GatewayPorts no' \
    'AllowAgentForwarding no' \
    'X11Forwarding no' \
    'ClientAliveInterval 5' \
    'ClientAliveCountMax 2' \
    > /etc/ssh/sshd_config.d/tars-test.conf \
 && sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
EXPOSE 22
CMD ["/bin/sh", "-c", "mkdir -p /run/sshd && exec /usr/sbin/sshd -D -e"]
