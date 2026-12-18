# Vendored YAML parser (`eemeli/yaml`)

The agent-config guard imports this bundle at runtime. The GitHub Action stays **dependency-free on runners** (Node 24, no `npm install` in CI for the action).

| Item | Value |
|------|--------|
| **Package** | `yaml@2.9.1` (ISC, no runtime deps) |
| **npm tarball integrity (sha512)** | `3NxN8+78OdzbT7C/WjGsyfPAtJaN3FNDsWxv7Y7mcDsT/oOmgW8BpyQQFFBnvZE3j9Y2Sdz1ULFLezL7Eb2yFw==` |
| **esbuild (bundle only)** | `0.25.9` |
| **Committed `yaml-2.9.1.mjs` sha256** | `fc29ee762205c38b8f5c79ea76dd58eb170ea9c6230fdb54f9b7eb141147e300` |

## Rebuild command

Run from the **`agent-config-guard/`** directory (same layout as the CI job in `.github/workflows/ci.yml`):

```bash
set -euo pipefail
cd agent-config-guard
EXPECTED_SHA256=fc29ee762205c38b8f5c79ea76dd58eb170ea9c6230fdb54f9b7eb141147e300
EXPECTED_INTEGRITY=3NxN8+78OdzbT7C/WjGsyfPAtJaN3FNDsWxv7Y7mcDsT/oOmgW8BpyQQFFBnvZE3j9Y2Sdz1ULFLezL7Eb2yFw==
rm -rf vendor-build && mkdir vendor-build && cd vendor-build
npm pack yaml@2.9.1
test "$(openssl dgst -sha512 -binary yaml-2.9.1.tgz | openssl base64 -A)" = "$EXPECTED_INTEGRITY"
npm init -y >/dev/null 2>&1
npm install yaml@2.9.1 esbuild@0.25.9
cp ../vendor/yaml-bundle-entry.mjs .
npx esbuild@0.25.9 yaml-bundle-entry.mjs --bundle --minify --platform=neutral --format=esm --outfile=../vendor/yaml-rebuild.mjs
test "$(sha256sum ../vendor/yaml-rebuild.mjs | awk '{print $1}')" = "$EXPECTED_SHA256"
cmp -s ../vendor/yaml-rebuild.mjs ../vendor/yaml-2.9.1.mjs
```

After rebuilding, update the **Committed … sha256** row in this file if the hash changed.

Entry point for the bundle: `yaml-bundle-entry.mjs` (re-exports `parseAllDocuments`, `visit`, `isScalar`, `isMap`, `isSeq`, `isAlias`, `isPair`, etc.).