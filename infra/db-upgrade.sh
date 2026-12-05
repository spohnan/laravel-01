#!/usr/bin/env bash
# Major PostgreSQL upgrade through RDS blue/green deployments. See "Upgrading PostgreSQL" in the README.
#
#   upgrade <major>   upgrade to this major version, in as many hops as RDS needs
#   status            show the current deployment's status
#   abort             before switchover: delete green and the deployment
#
# upgrade asks before each step that interrupts the database or deletes anything,
# and picks up where it stopped when run again. STACK selects the stack
# (default: stackName in cdk.json).
set -euo pipefail

INFRA=$(cd "$(dirname "$0")" && pwd)
STACK=${STACK:-$(node -p "require('$INFRA/cdk.json').context.stackName")}
NAME=$(echo "$STACK" | tr '[:upper:]' '[:lower:]')-postgres-upgrade

say() { printf '\n==> %s\n' "$*"; }
die() { echo "$*" >&2; exit 1; }

confirm() {
    local answer
    read -rp "$1 [y/N] " answer < /dev/tty
    [[ $answer == y ]] || die "Stopped. Run the same command again to continue from here."
}

output() {
    aws cloudformation describe-stacks --stack-name "$STACK" \
        --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

deploy() {
    say "Deploying $STACK $*"
    (cd "$INFRA" && npx cdk deploy -c stackName="$STACK" "$@")
}

instance_id() {
    local arn
    arn=$(output DatabaseArn)
    [[ $arn && $arn != None ]] || die "$STACK has no DatabaseArn output: deploy it with the current infra/ first."
    echo "${arn##*:}"
}

engine_version() {
    aws rds describe-db-instances --db-instance-identifier "$(instance_id)" \
        --query 'DBInstances[0].EngineVersion' --output text
}

deployment() {
    aws rds describe-blue-green-deployments \
        --filters Name=blue-green-deployment-name,Values="$NAME" \
        --query "BlueGreenDeployments[0].$1" --output text
}

wait_for() {
    local status
    while status=$(deployment Status) && [[ $status != "$1" ]]; do
        case $status in
            INVALID_CONFIGURATION | SWITCHOVER_FAILED) die "$status: $(deployment StatusDetails)" ;;
            None) [[ $1 == None ]] || die "The blue/green deployment disappeared." ;;
        esac
        echo "  $status..."
        sleep 30
    done
}

# The highest version RDS can upgrade the instance to directly, without passing the target major.
next_hop() {
    aws rds describe-db-engine-versions --engine postgres --engine-version "$1" \
        --query 'DBEngineVersions[0].ValidUpgradeTarget[?IsMajorVersionUpgrade].EngineVersion' --output text |
        tr '\t' '\n' | awk -F. -v target="$2" '$1 <= target' | sort -V | tail -1
}

reboot_if_pending() {
    local id apply
    id=$(instance_id)
    apply=$(aws rds describe-db-instances --db-instance-identifier "$id" \
        --query 'DBInstances[0].DBParameterGroups[0].ParameterApplyStatus' --output text)
    [[ $apply == pending-reboot ]] || return 0
    confirm "Logical replication needs a reboot of $id: a minute or two of downtime. Reboot now?"
    aws rds reboot-db-instance --db-instance-identifier "$id" > /dev/null
    aws rds wait db-instance-available --db-instance-identifier "$id"
}

start_hop() {
    local current=$1 target=$2 hop
    hop=$(next_hop "$current" "$target")
    [[ $hop ]] || die "RDS offers no major upgrade from $current towards $target."

    deploy -c postgresVersion="${current%%.*}" -c postgresUpgradeVersion="${hop%%.*}"
    reboot_if_pending

    say "Creating green on $hop (a copy of the database; this can take a while)"
    aws rds create-blue-green-deployment --blue-green-deployment-name "$NAME" \
        --source "$(output DatabaseArn)" --target-engine-version "$hop" \
        --target-db-parameter-group-name "$(output UpgradeParameterGroup)" > /dev/null
}

switchover() {
    wait_for AVAILABLE
    say "Green is in sync. Don't deploy until this upgrade finishes: migrations wouldn't reach green."
    confirm "Switch over? Connections fail for about a minute."
    aws rds switchover-blue-green-deployment \
        --blue-green-deployment-identifier "$(deployment BlueGreenDeploymentIdentifier)" > /dev/null
}

finish_hop() {
    # Switchover renames the old (blue) instance with this suffix and gives green its name.
    local old
    old=$(instance_id)-old1
    say "Switched over: the app now runs on PostgreSQL $(engine_version)."
    confirm "Delete the old instance $old? A final snapshot is kept."
    aws rds delete-blue-green-deployment \
        --blue-green-deployment-identifier "$(deployment BlueGreenDeploymentIdentifier)" > /dev/null
    aws rds modify-db-instance --db-instance-identifier "$old" \
        --no-deletion-protection --apply-immediately > /dev/null
    aws rds delete-db-instance --db-instance-identifier "$old" \
        --final-db-snapshot-identifier "$old-final" > /dev/null
    say "Deleting $old (final snapshot $old-final)"
    aws rds wait db-instance-deleted --db-instance-identifier "$old"
    wait_for None
}

upgrade() {
    local target=$1 current
    [[ $target =~ ^[0-9]+$ ]] || die "Give the target as a major version, e.g. 19."

    while true; do
        case $(deployment Status) in
            None)
                current=$(engine_version)
                ((${current%%.*} < target)) || break
                start_hop "$current" "$target"
                ;;
            PROVISIONING | AVAILABLE) switchover ;;
            SWITCHOVER_IN_PROGRESS) wait_for SWITCHOVER_COMPLETED ;;
            SWITCHOVER_COMPLETED) finish_hop ;;
            DELETING) wait_for None ;;
            *) die "Blue/green deployment $NAME: $(deployment Status) $(deployment StatusDetails)" ;;
        esac
    done

    current=$(engine_version)
    ((${current%%.*} == target)) || die "The instance runs $current, past the target $target."
    # Brings the stack in line with the instance: the version and the parameter group green came up with.
    deploy -c postgresVersion="$target"

    if [[ $STACK == "$(node -p "require('$INFRA/cdk.json').context.stackName")" ]]; then
        sed -i.bak "s/^POSTGRES_VERSION=.*/POSTGRES_VERSION=$target/" "$INFRA/../versions.env"
        rm "$INFRA/../versions.env.bak"
        say "Done: $STACK runs PostgreSQL $current. POSTGRES_VERSION in versions.env is now $target: commit it, and rebuild the dev container to match."
    else
        say "Done: $STACK runs PostgreSQL $current. Deploy it with POSTGRES=$target from now on; versions.env is unchanged."
    fi
}

case ${1:-} in
    upgrade) upgrade "${2:?usage: $0 upgrade <major>, e.g. 19}" ;;
    status) echo "$(deployment Status) $(deployment StatusDetails)" ;;
    abort)
        aws rds delete-blue-green-deployment --delete-target \
            --blue-green-deployment-identifier "$(deployment BlueGreenDeploymentIdentifier)" > /dev/null
        echo "Deleting the deployment and the green instance."
        ;;
    *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
