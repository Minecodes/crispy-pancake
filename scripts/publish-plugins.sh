#!/bin/bash
set -euo pipefail

current=$(git rev-parse --abbrev-ref HEAD)
version=$(node -e "console.log(require('./package.json').version);")
dist="plugins/v$version"

echo "Publishing plugins: $current -> $dist (v$version)"

if git show-ref --verify --quiet "refs/heads/$dist"; then
  git branch -D "$dist"
fi

git checkout --orphan "$dist"
git reset
rm -rf .js .dist

echo "Compiling TypeScript..."
npx tsc --project tsconfig.production.json
BRANCH="$dist" npm run build:manifest

if [ ! -d ".dist" ] || [ -z "$(ls -A .dist)" ]; then
  echo "ERROR: Manifest generation failed - .dist is missing or empty"
  exit 1
fi

echo "Copying .js/plugins -> .js/src/plugins"
node ./scripts/copy-legacy-plugin-path.js

git add -f public/static .dist .js/src/plugins total.svg
git commit -m "chore: publish plugins"
git push -f origin "$dist"
git checkout -f "$current"
echo "Published to $dist"
