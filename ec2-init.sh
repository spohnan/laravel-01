#!/usr/bin/env bash
#
# Sets up a fresh Amazon Linux EC2 instance to develop this app in its dev container.
#
# Run it twice; it works out which stage you're at and carries on from there:
#
#   Stage 1 (host, new instance)   Install git and clone the repo.
#   Stage 2 (host, repo cloned)    Install Docker + plugins, then reboot for docker group membership.
#   Stage 3 (inside dev container) Create .env, app key, npm install, migrate.
#
#   1. On the new instance (stages 1 + 2, then reboot):
#        curl -fsSL https://raw.githubusercontent.com/spohnan/laravel-01/main/ec2-init.sh | bash
#   2. In the dev container terminal (stage 3):
#        ./ec2-init.sh
#
# Options:
#   ./ec2-init.sh            # do the next stage
#   ./ec2-init.sh --stage N  # force a stage (1, 2 or 3)
#   ./ec2-init.sh --help

set -euo pipefail

REPO_URL="https://github.com/spohnan/laravel-01.git"
REPO_DIR="$HOME/laravel-01"
MIN_DISK_GB=30
MIN_MEM_GB=4

bold=$'\e[1m' green=$'\e[32m' yellow=$'\e[33m' red=$'\e[31m' reset=$'\e[0m'
step() { printf '\n%s==> %s%s\n' "$bold" "$*" "$reset"; }
ok()   { printf '%s✔ %s%s\n' "$green" "$*" "$reset"; }
warn() { printf '%s! %s%s\n' "$yellow" "$*" "$reset"; }
die()  { printf '%s✘ %s%s\n' "$red" "$*" "$reset" >&2; exit 1; }

next() { printf '\n%sNext, run:  %s%s\n' "$bold" "$*" "$reset"; }

usage() { sed -n '3,/^$/s/^# \{0,1\}//p' "$0"; }

in_container() { [ -f /.dockerenv ] || [ -n "${REMOTE_CONTAINERS:-}" ] || [ -n "${CODESPACES:-}" ]; }

# When piped through `curl | bash` there is no script file, so $0 is "bash".
script_dir() {
    local src="${BASH_SOURCE[0]:-}"
    [ -n "$src" ] && [ -f "$src" ] && cd "$(dirname "$src")" && pwd
}

in_repo() {
    local dir
    dir=$(script_dir) || return 1
    [ -f "$dir/.devcontainer/devcontainer.json" ]
}

preflight_host() {
    command -v dnf >/dev/null || die "This script expects Amazon Linux (dnf not found)."

    local disk_gb mem_gb
    disk_gb=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc '0-9')
    mem_gb=$(awk '/MemTotal/ { printf "%d", $2 / 1024 / 1024 + 0.5 }' /proc/meminfo)

    if [ "$disk_gb" -lt "$MIN_DISK_GB" ]; then
        warn "Only ${disk_gb}GB free disk. Rust builds and container images need ~${MIN_DISK_GB}GB."
        warn "Grow the EBS root volume (e.g. to 50GB) or expect 'no space left on device' errors."
    fi
    if [ "$mem_gb" -lt "$MIN_MEM_GB" ]; then
        warn "Only ${mem_gb}GB RAM. cargo builds can be killed (OOM) below ~${MIN_MEM_GB}GB; use t4g.medium (Graviton) or larger."
    fi
}

stage_clone() {
    step "Stage 1/3: Installing git and cloning the repo"
    preflight_host

    command -v git >/dev/null || sudo dnf install -y git
    ok "git $(git --version | awk '{print $3}')"

    if [ -d "$REPO_DIR/.git" ]; then
        ok "Repo already cloned at $REPO_DIR"
    else
        git clone "$REPO_URL" "$REPO_DIR"
        ok "Cloned into $REPO_DIR"
    fi

    # Hand off to the cloned copy so it carries straight on into the Docker stage.
    exec bash "$REPO_DIR/ec2-init.sh"
}

install_cli_plugin() {
    local name=$1 url=$2 dest=/usr/local/lib/docker/cli-plugins/docker-$1
    sudo mkdir -p "$(dirname "$dest")"
    sudo curl -fsSL "$url" -o "$dest"
    sudo chmod +x "$dest"
    ok "$(sudo docker "$name" version | head -1)"
}

stage_docker() {
    step "Stage 2/3: Installing Docker"
    preflight_host

    command -v docker >/dev/null || sudo dnf install -y docker
    sudo systemctl enable --now docker
    sudo usermod -aG docker "$USER"
    ok "$(sudo docker --version)"

    # The dnf docker package ships buildx/compose versions too old for dev containers.
    local arch ver
    arch=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
    ver=$(curl -fsSL https://api.github.com/repos/docker/buildx/releases/latest | grep -oP '"tag_name": "\K[^"]+') ||
        die "Couldn't look up the latest buildx release (GitHub API rate limit?). Wait a bit and rerun."
    [ -n "$ver" ] || die "Couldn't parse the latest buildx version. Rerun in a few minutes."

    install_cli_plugin buildx "https://github.com/docker/buildx/releases/download/${ver}/buildx-${ver}.linux-${arch}"
    install_cli_plugin compose "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)"

    prompt_reboot
}

prompt_reboot() {
    step "Reboot needed"
    echo "You were added to the 'docker' group, but that only takes effect in a fresh session."
    echo "After the reboot:"
    echo "  1. Reconnect with VS Code Remote-SSH and open $REPO_DIR"
    echo "  2. Run 'Dev Containers: Reopen in Container' from the command palette"
    echo "  3. Wait for the container build, then in its terminal run: ./ec2-init.sh"
    echo

    local reply=""
    # Read from the terminal so the prompt still works under `curl | bash`.
    if [ -r /dev/tty ]; then
        read -rp "Reboot now? [y/N] " reply </dev/tty
    fi
    if [[ "$reply" =~ ^[Yy]$ ]]; then
        sudo reboot
    else
        warn "Not rebooting. Run 'sudo reboot' when ready."
    fi
}

stage_app() {
    step "Stage 3/3: Initializing the Laravel app"
    cd "$(script_dir)"

    if [ -f .env ]; then
        ok ".env already exists, leaving it alone"
    else
        cp .env.example .env
        ok "Created .env from .env.example"
    fi

    if grep -q '^APP_KEY=$' .env; then
        laravel key:generate
    else
        ok "APP_KEY already set"
    fi

    npm install

    # The db container may still be starting on first build.
    local tries=30
    until pg_isready -q -h 127.0.0.1; do
        ((--tries)) || die "Postgres isn't accepting connections on 127.0.0.1:5432."
        sleep 1
    done
    laravel migrate --force

    printf '\n%s✔ Done. Start the app with:  laravel dev   → http://localhost:8000%s\n' "$green$bold" "$reset"
}

main() {
    case "${1:-}" in
        -h | --help) usage; exit 0 ;;
        --stage)
            case "${2:-}" in
                1) stage_clone ;;
                2) stage_docker ;;
                3) stage_app ;;
                *) die "--stage needs 1, 2 or 3" ;;
            esac
            exit 0
            ;;
        "") ;;
        *) usage; exit 1 ;;
    esac

    if in_container; then
        stage_app
    elif ! in_repo; then
        stage_clone
    elif ! command -v docker >/dev/null; then
        stage_docker
    elif ! id -nG | grep -qw docker; then
        warn "Docker is installed but this session isn't in the docker group yet."
        prompt_reboot
    else
        ok "Host is ready."
        echo "Open $(script_dir) in VS Code (Remote-SSH) and run 'Dev Containers: Reopen in Container'."
        next "./ec2-init.sh   (in the dev container terminal)"
    fi
}

main "$@"
