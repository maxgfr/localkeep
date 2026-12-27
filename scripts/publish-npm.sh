#!/usr/bin/env bash
# Publishes on npm the very tarball of the GitHub release, when npm does not have that version. Without a token: npm
# trusts release.yml. It only trusts a workflow for a package that exists: the first version is published by hand.
set -euo pipefail

npm=$(npm --version)
if [ "$(printf '%s\n' 11.5.1 "$npm" | sort -V | head -n 1)" != 11.5.1 ]; then
  echo "::error::npm $npm knows nothing of trusted publishing: 11.5.1 at least"
  exit 1
fi

version=$(jq -r .version package.json)
rm -rf release && mkdir release
status=$(curl --silent --show-error --retry 3 --output release/npm.json --write-out '%{http_code}' \
  https://registry.npmjs.org/localkeep)
case "$status" in
  200) ;;
  404)
    echo "::notice::localkeep is not on npm yet: publish the localkeep.tgz of the release v$version by hand"
    exit 0
    ;;
  *)
    echo "::error::npm answered $status"
    exit 1
    ;;
esac
if jq -e --arg version "$version" '.versions | has($version)' release/npm.json >/dev/null; then
  echo "npm has localkeep $version already"
  exit 0
fi
gh release download "v$version" --pattern localkeep.tgz --dir release
npm publish ./release/localkeep.tgz
