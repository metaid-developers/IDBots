# Runbook: fake-account and jump-host cleanup

Incident response for accounts that were created without a real phone number.
The 2026-12 staging incident combined a public test environment, fake SMS with
a predictable number range, and seeded accounts: an attacker signed in, pulled
trial quota, exported mnemonics, and ran tenant containers as network scanners.

Everything here is operator-run on the affected host. Do step 1 first: the
cleanup destroys evidence if it runs before the backup.

## 1. Freeze and back up

```bash
# Stop new sign-ups and provisioning while the cleanup runs.
docker compose --env-file /etc/idbots/deploy.env -f compose.yml stop control-plane

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
install -m 0600 /var/lib/docker/volumes/idbots_cp-data/_data/cp.sqlite \
  "/root/incident-$STAMP-cp.sqlite"
cp -p /etc/idbots/cp.env "/root/incident-$STAMP-cp.env"
docker ps -a --filter 'name=idb-t_' --format '{{.Names}}\t{{.Image}}\t{{.Status}}' \
  | tee "/root/incident-$STAMP-containers.txt"
docker network inspect idbots_tenants > "/root/incident-$STAMP-network.json"
```

Record the host, the operator, and the UTC time in the ops log.

## 2. Identify the accounts

Bring the control plane back up in a maintenance window (the edge gate should
already keep the public out) and list what matches the compromised range:

```bash
docker compose --env-file /etc/idbots/deploy.env -f compose.yml up -d control-plane
docker exec idbots-control-plane-1 node dist/cli.js user list --phone +8613900000000
docker exec idbots-control-plane-1 node dist/cli.js tenant list
```

Cross-check the audit trail before deleting anything:

```sql
SELECT at, actor, action, target, detail_json FROM audit_log
 WHERE action LIKE 'security.%' OR action LIKE 'sensitive.%'
 ORDER BY at;
```

Write down the user ids, their tenant ids, and the container names.

## 3. Disable the accounts first

Disabling is reversible and immediately blocks the container invite gate, so it
comes before any container is touched:

```bash
for id in u_fake1 u_fake2; do
  docker exec idbots-control-plane-1 node dist/cli.js user disable "$id" --as cleanup
done
```

A disabled account can no longer obtain, wake, repair, or upgrade a container
(`security.invite_gate.refused`), and its sessions stop working.

## 4. Stop and remove the containers

```bash
docker ps -aq --filter 'name=idb-t_' | xargs -r docker rm -f
docker volume ls -q --filter 'name=idb-t_' | xargs -r docker volume rm
```

Remove only the volumes of the compromised tenants when the host also serves
legitimate ones. The startup reconciler notices the missing containers; because
the accounts are disabled, recovery is refused and the tenant rows land in
`failed` with an `invite gate refused:` message. Confirm with `tenant show ID`.

## 5. Revoke sessions, reverify grants, and SMS codes

```sql
DELETE FROM sessions WHERE user_id IN ('u_fake1', 'u_fake2');
DELETE FROM reverify WHERE user_id IN ('u_fake1', 'u_fake2');
DELETE FROM sms_codes WHERE phone_e164 LIKE '+86139000000%';
```

## 6. Rotate what the attacker could have read

- `CP_MASTER_KEY` if gateway secrets may have been exposed: generate a new key
  (`openssl rand -base64 32`), re-encrypt, and restart. See
  `deploy/runbooks/secret-rotation.md`.
- The gateway secret of every surviving tenant:
  `tenant rotate-secret ID --as cleanup` (a disabled account is refused by
  design, so only rotate for tenants that stay).
- The invite partner token and the SMS access key if they lived on a host the
  attacker could read.
- Any number listed in `CP_FAKE_SMS_NUMBERS`: the list must be empty on an
  internet-facing origin, and the control plane now refuses to start with it.

## 7. Close the hole

- `CP_SMS_MODE=fake` and a non-empty `CP_FAKE_SMS_NUMBERS` must be gone from
  `/etc/idbots/cp.env`; `CP_SMS_FAKE_ORIGIN_EXPLICIT` must be unset.
- Staging must not point at a production quota upstream.
- The staging edge gate must be configured (`IDBOTS_GATE_ALLOW_CIDRS`).

## 8. Verify

```bash
bash deploy/hosts/commercial-preflight.sh staging        # or production
docker exec idbots-control-plane-1 node dist/cli.js tenant list
docker ps --filter 'name=idb-t_' --format '{{.Names}}'     # only expected tenants
```

From a network outside the allowlist,
`curl -s -o /dev/null -w '%{http_code}' https://staging.{APP_DOMAIN}/health`
must answer `403`.

Record the cleanup (what was removed, what was rotated, who approved it) in the
ops log and keep the step-1 evidence with the incident record.
