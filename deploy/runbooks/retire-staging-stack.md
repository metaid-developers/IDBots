# Runbook: retire the legacy `idbots` stack (former staging)

Owner ruling (2026-12-14): staging is no longer maintained. The old
`docker compose` project `idbots` is still running on `47.83.131.56`
alongside the production stack `idbots-prod` (29 tenant containers plus one
control plane). The tenant `idb-t_dsv6qumt2qw3w6tummhg`
(`tenant:1.1.4-ddc42de`) in that old stack was the source of the infinite
MVC gas-subsidy loop. Both stacks currently point at the production
`https://www.metaso.network/assist-open-api` upstream, so the old stack must
not keep running.

This runbook is destructive only in Phase 2. Phase 0 and Phase 1 are
reversible and should be executed as soon as the owner's written approval is
recorded.

## 0. Approval and preconditions (do not skip)

- Written owner approval recorded (who, when, what data may be discarded).
- Confirm every tenant in the old `idbots` project is test/non-production
  data. If any tenant belongs to a real user, export/migrate that tenant
  first; do **not** delete its volume.
- Confirm `idbots-prod` is healthy and serving the production domain:

  ```bash
  docker ps --filter label=com.docker.compose.project=idbots-prod \
    --format '{{.Names}}\t{{.Image}}\t{{.Status}}'
  curl -fsS https://app.{APP_DOMAIN}/health
  ```

- Record the old stack inventory and labels. The compose project label is
  the source of truth — do not guess by container name alone, because both
  stacks use `idb-t_*` tenant names and the backup/nightly scripts match that
  prefix globally:

  ```bash
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "/root/retire-idbots-$STAMP"
  docker ps -a --filter label=com.docker.compose.project=idbots \
    --format '{{.Names}}\t{{.Image}}\t{{.Status}}' \
    | tee "/root/retire-idbots-$STAMP/old-containers.txt"
  docker network ls --filter label=com.docker.compose.project=idbots \
    | tee "/root/retire-idbots-$STAMP/old-networks.txt"
  docker volume ls --filter label=com.docker.compose.project=idbots \
    | tee "/root/retire-idbots-$STAMP/old-volumes.txt"
  docker inspect idb-t_dsv6qumt2qw3w6tummhg \
    --format '{{index .Config.Labels "com.docker.compose.project"}} {{.Config.Image}}' \
    | tee "/root/retire-idbots-$STAMP/looping-tenant.txt"
  ```

  The last command must print `idbots tenant:1.1.4-ddc42de`. If it prints
  `idbots-prod`, stop: the container naming assumption is wrong and this
  runbook must not be continued until the mapping is re-checked.

## 1. Immediate quiesce (reversible)

The old control plane is stopped first so it can no longer provision or
restart tenants; then the old tenants are stopped. Volumes and container
definitions are kept for rollback.

```bash
# 1a. Optional incident brake: stop only the looping old-stack tenant now.
docker stop idb-t_dsv6qumt2qw3w6tummhg

# 1b. Stop the old control plane and every old tenant, never the prod stack.
OLD_IDS="$(docker ps -q --filter label=com.docker.compose.project=idbots)"
[ -n "$OLD_IDS" ] && docker update --restart=no $OLD_IDS
OLD_CP="$(docker ps -aq --filter label=com.docker.compose.project=idbots \
  --filter name=control-plane)"
[ -n "$OLD_CP" ] && docker stop $OLD_CP
OLD_TENANTS="$(docker ps -q --filter label=com.docker.compose.project=idbots \
  --filter name=idb-t_)"
[ -n "$OLD_TENANTS" ] && docker stop $OLD_TENANTS
```

Verify production did not move:

```bash
docker ps --filter label=com.docker.compose.project=idbots-prod \
  --format '{{.Names}}\t{{.Status}}'
curl -fsS https://app.{APP_DOMAIN}/health
# old stack must have no running containers
docker ps --filter label=com.docker.compose.project=idbots
```

Watch the production access logs / Metaso server logs for any remaining
`address-init` / `address-reward` bursts from this host. The fixed client
also memoizes `already` and stops retrying, but removing the old stack is the
final environment fix.

## 2. Remove the old stack (after the retention window / data sign-off)

Remove only resources whose compose-project label is `idbots` (or whose
container ID came from the Phase 0 inventory). Never run a global
`docker system prune` or `docker volume prune` on this shared host.

```bash
# Containers (keep volumes for now).
docker rm $(docker ps -aq --filter label=com.docker.compose.project=idbots)

# Networks created by the old project. Confirm the network name first from
# the Phase 0 inventory; production uses idbots-prod_*.
docker network rm idbots_edge idbots_cp-docker idbots_tenants idbots_monitoring

# Volumes: only after explicit owner confirmation that old test data may be
# deleted. List first, then remove one by one from the inventory file.
docker volume ls --filter label=com.docker.compose.project=idbots
# docker volume rm <old volume names from old-volumes.txt>
```

If the old compose file is still at `/opt/idbots/deploy/compose.yml` and the
old env at `/etc/idbots/deploy.env`, the equivalent project-scoped teardown
is `docker compose -p idbots --env-file /etc/idbots/deploy.env -f <old
compose file> down` (omit `-v` until volumes are approved for deletion).

## 3. Host cleanup

- Remove the old `172.30.0.0/16` tenant subnet from the host firewall lists
  (`IDBOTS_TENANT_SUBNET` / `IDBOTS_CP_IP` in
  `/etc/idbots/firewall.env` or wherever the host unit reads them); keep the
  production `172.31.0.0/16` entry. Then:

  ```bash
  sudo systemctl restart idbots-firewall.service
  sudo /opt/idbots/firewall-verify.sh
  ```

- Remove the old staging DNS record / Caddy site if it is no longer needed,
  and remove the old host row from the retired control plane's database (the
  control plane is already stopped, so this is bookkeeping only).
- The production nightly backup discovers running `idb-t_*` containers
  globally. After Phase 1 those old containers are stopped and excluded;
  confirm `/opt/idbots/backup/backup-nightly.sh` output lists only
  `idbots-prod` tenants before the next 03:05 run.
- Do not run `backup-nightly.sh` with a broad rollback while both stacks are
  present; its `idb-t_*` filter crosses compose projects.

## 4. Rollback

Until Phase 2 removes containers/volumes, rollback is:

```bash
docker update --restart=unless-stopped <old container ids>
docker start <old control-plane id> <old tenant ids>
```

After Phase 2 containers are gone, rollback means recreating the old compose
project from its old compose/env files and reusing the retained volumes; do
not delete volumes until the owner has confirmed no restore is needed.

## 5. Verification / closure

- `docker ps -a --filter label=com.docker.compose.project=idbots` is empty
  (or only stopped containers before Phase 2).
- `docker ps --filter label=com.docker.compose.project=idbots-prod` shows the
  production control plane and all production tenants healthy.
- `https://app.{APP_DOMAIN}/health` returns `{"ok":true,...}`.
- No `address-init` / `address-reward` requests originate from the retired
  stack after Phase 1.
- Firewall verify passes and no old `172.30.*` rules remain.
