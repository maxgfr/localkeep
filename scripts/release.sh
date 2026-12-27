#!/usr/bin/env bash
# Releases the version of package.json, unless it is out already. The files go to a draft, published last with its tag:
# stopped anywhere, nothing shows and no tag is left, and the next run starts again. Needs `gh` signed in.
set -euo pipefail

# Same names in every release: only the tag changes in an app's package.json.
FILES=(release/localkeep.tgz dist/localkeep.min.js dist/localkeep-pqbox.min.js
  dist/localkeep-switch.min.js dist/localkeep.html dist/localkeep-courier.js)

tag="v$(jq -r .version package.json)"
case "$(gh release view "$tag" --json isDraft --jq .isDraft 2>/dev/null || true)" in
  false)
    echo "$tag is out already"
    exit 0
    ;;
  true) gh release delete "$tag" --yes ;;
esac
bun run release:files
gh release create "$tag" "${FILES[@]}" --draft --title "$tag" --generate-notes --target "$(git rev-parse HEAD)"
gh release edit "$tag" --draft=false
