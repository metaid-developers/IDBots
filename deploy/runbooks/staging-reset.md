# Runbook: staging reset

> Staging is no longer maintained (owner ruling 2026-12-14). This reset
> runbook is historical; for the remaining legacy `idbots` stack on the
> shared host use `retire-staging-stack.md`.

Wipes ALL staging test data. Requires the owner's written approval (chat
record or email, attached to the ops log). Staging may be wiped by the
owner's decision (`00-program-plan.md`); production never.

## 1. Approval and notice

- Written owner approval recorded (who, when).
- Robot notice in the team group: staging goes down for a wipe at {time},
  test users must re-register.

## 2. Stop everything

```bash
cd /opt/idbots/deploy
docker compose --env-file /etc/idbots/deploy.env -f compose.yml -f compose.monitoring.yml down
docker ps -aq --filter 'name=idb-t_' | xargs -r docker rm -f
```

## 3. Destroy the data

```bash
docker volume ls -q --filter 'name=idb-t_' | xargs -r docker volume rm
docker volume rm idbots_cp-data idbots_caddy-data idbots_caddy-config \
  idbots_prometheus-data idbots_alertmanager-data
# OSS staging backups (if the staging bucket exists): remove tenants/* and
# control-plane/* prefixes in the console or with ossutil rm -r.
```

## 4. Bring it back

```bash
docker compose --env-file /etc/idbots/deploy.env -f compose.yml -f compose.monitoring.yml up -d
# then re-seed per deploy-control-plane.md § first boot: invites, redeem
# codes (staging batch), host row (capacity 27).
```

Staging is internet-facing, so a reset MUST NOT re-enable fake SMS:
`CP_SMS_MODE=fake` and any non-empty `CP_FAKE_SMS_NUMBERS` make the control
plane refuse to start, and `CP_SMS_FAKE_ORIGIN_EXPLICIT` is no longer
supported. Register test users with the real SMS provider, or keep
registration closed and seed accounts directly in SQLite. Before opening the
host again, confirm that `/etc/idbots/deploy.env` still carries the staging
edge gate (`IDBOTS_GATE_ALLOW_CIDRS`) and that staging points at an internal
stub or an allowlisted sandbox, never at a production quota upstream.

## 5. Verify the reset

```bash
curl -s https://staging.{APP_DOMAIN}/health                    # from an allowlisted network
docker ps --filter 'name=idb-t_' --format '{{.Names}}'          # empty
bash deploy/hosts/commercial-preflight.sh staging              # must pass
```

From a network that is NOT in `IDBOTS_GATE_ALLOW_CIDRS`,
`curl -s -o /dev/null -w '%{http_code}' https://staging.{APP_DOMAIN}/health`
must answer `403`. Prove the sign-up loop with a real SMS code (or a seeded
account), never with a fixed code.

Record the reset (date, approver, what was wiped) in the ops log.
