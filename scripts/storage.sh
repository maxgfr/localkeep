#!/usr/bin/env bash
# Starts a real storage in Docker, empty and made for one run of storages/real.test.ts, and prints its target in JSON.
#   LOCALKEEP_STORAGE=$(scripts/storage.sh gitea) bun test storages
# Its accounts and its secrets are made here, and go with the container: docker rm -f localkeep-<name>
set -euo pipefail

name=${1:?which one: gitea, forgejo, gitlab, rustfs, versitygw, nextcloud, apache, rclone}
box=localkeep-$name
secret=$(openssl rand -hex 16)
start() { docker run --detach --rm --name "$box" "$@" >&2; }
# wait <seconds> <command...>
wait_for() {
  local left=$1
  shift
  until "$@" >/dev/null 2>&1; do
    ((left -= 2)) || true
    if ((left <= 0)); then
      docker logs --tail 60 "$box" >&2
      exit 1
    fi
    sleep 2
  done
}
answers() { curl --silent --fail --output /dev/null "$1"; }

case $name in
  gitea | forgejo)
    image=docker.io/gitea/gitea:latest
    [[ $name == forgejo ]] && image=codeberg.org/forgejo/forgejo:15
    start --publish 3000:3000 --env GITEA__security__INSTALL_LOCK=true \
      --env FORGEJO__security__INSTALL_LOCK=true "$image"
    url=http://localhost:3000
    wait_for 120 answers "$url/api/v1/version"
    admin() { docker exec --user git "$box" "$name" admin user "$@"; }
    admin create --username me --password "$secret" --email me@example.com --must-change-password=false >&2
    token=$(admin generate-access-token --username me --token-name localkeep --scopes write:repository,write:user --raw)
    curl --silent --fail --output /dev/null "$url/api/v1/user/repos" --header "authorization: token $token" \
      --json '{"name":"data","private":true}'
    jq --null-input --compact-output --arg url "$url" --arg token "$token" \
      '{kind: "gitea", url: $url, repo: "me/data", token: $token}'
    ;;
  gitlab)
    url=http://localhost:8929
    start --publish 8929:8929 --shm-size 256m --env GITLAB_OMNIBUS_CONFIG="
      external_url '$url'
      puma['worker_processes'] = 2
      sidekiq['concurrency'] = 5
      prometheus_monitoring['enable'] = false
    " gitlab/gitlab-ce:latest
    wait_for 900 answers "$url/users/sign_in"
    token=glpat-$(openssl rand -hex 10)
    docker exec "$box" gitlab-rails runner "
      t = User.find_by_username('root').personal_access_tokens.create!(
        scopes: ['api'], name: 'localkeep', expires_at: 2.days.from_now) { |x| x.set_token('$token') }
    " >&2
    curl --silent --fail --output /dev/null "$url/api/v4/projects" --header "authorization: Bearer $token" \
      --json '{"name":"data","visibility":"private"}'
    jq --null-input --compact-output --arg url "$url" --arg token "$token" \
      '{kind: "gitlab", url: $url, repo: "root/data", token: $token}'
    ;;
  rustfs | versitygw)
    port=9000
    if [[ $name == rustfs ]]; then
      start --publish 9000:9000 --env RUSTFS_ACCESS_KEY=localkeep --env RUSTFS_SECRET_KEY="$secret" rustfs/rustfs:latest
    else
      port=7070
      start --publish 7070:7070 --env ROOT_ACCESS_KEY=localkeep --env ROOT_SECRET_KEY="$secret" \
        versity/versitygw:latest posix /tmp
    fi
    url=http://localhost:$port
    export AWS_ACCESS_KEY_ID=localkeep AWS_SECRET_ACCESS_KEY=$secret AWS_DEFAULT_REGION=us-east-1
    wait_for 60 aws s3api list-buckets --endpoint-url "$url"
    aws s3api create-bucket --bucket data --endpoint-url "$url" >&2
    jq --null-input --compact-output --arg url "$url" --arg secret "$secret" \
      '{kind: "s3", endpoint: $url, region: "us-east-1", bucket: "data", accessKeyId: "localkeep", secretAccessKey: $secret}'
    ;;
  nextcloud)
    start --publish 8080:80 --env SQLITE_DATABASE=nextcloud --env NEXTCLOUD_ADMIN_USER=me \
      --env NEXTCLOUD_ADMIN_PASSWORD="$secret" --env NEXTCLOUD_TRUSTED_DOMAINS=localhost nextcloud:apache
    url=http://localhost:8080
    installed() { curl --silent "$url/status.php" | jq --exit-status .installed; }
    wait_for 240 installed
    jq --null-input --compact-output --arg url "$url" --arg secret "$secret" \
      '{kind: "webdav", url: ($url + "/remote.php/dav/files/me"), username: "me", password: $secret}'
    ;;
  apache)
    # shellcheck disable=SC2016 # expanded in the container
    start --publish 8080:80 --env SECRET="$secret" httpd:2.4 sh -c '
      mkdir -p /dav && htpasswd -bc /passwords me "$SECRET" && chown -R www-data /dav
      sed -i -E "s/^#(LoadModule (dav|dav_fs)_module)/\1/" conf/httpd.conf
      cat >> conf/httpd.conf <<EOF
DavLockDB /tmp/DavLock
Alias /dav /dav
<Directory /dav>
  Dav On
  AuthType Basic
  AuthName dav
  AuthUserFile /passwords
  Require valid-user
</Directory>
EOF
      exec httpd-foreground'
    reachable() { curl --silent --output /dev/null http://localhost:8080/; }
    wait_for 60 reachable
    jq --null-input --compact-output --arg secret "$secret" \
      '{kind: "webdav", url: "http://localhost:8080/dav", username: "me", password: $secret}'
    ;;
  rclone)
    start --publish 8080:8080 rclone/rclone:latest serve webdav /tmp --addr :8080 --user me --pass "$secret"
    reachable() { curl --silent --output /dev/null http://localhost:8080/; }
    wait_for 60 reachable
    jq --null-input --compact-output --arg secret "$secret" \
      '{kind: "webdav", url: "http://localhost:8080", username: "me", password: $secret}'
    ;;
  *)
    echo "unknown storage: $name" >&2
    exit 2
    ;;
esac
