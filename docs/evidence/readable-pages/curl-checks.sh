#!/bin/sh
# The readable-pages curl block (docs/plans/readable-pages.md, the test path): status, the headers that matter and the
# start of each body, for every handler. Usage: curl-checks.sh <base URL>. No cookies, no credentials: signed out only.
B="${1:?base URL}"
H='^(HTTP/|(content-type|cache-control|x-robots-tag|vary|link|location|content-encoding|strict-transport-security):)'
show() { # show <label> <curl args...>
  label="$1"; shift
  echo "=== $label"
  curl -s -D - -o /tmp/readable-body.$$ "$@" | tr -d '\r' | grep -iE "$H" \
    | sed -E '/^location: \/auth\/sign-in\?return_to=/I! s#^(location:).*#\1 [redacted]#I'
  [ "${LIMIT:-400}" -gt 0 ] && head -c "${LIMIT:-400}" /tmp/readable-body.$$ && echo; echo
}
LIMIT=0 show "GET / (HTML)" "$B/"
echo "  h1: $(curl -s "$B/" | grep -o '<h1>[^<]*</h1>')"
echo "  root: $(curl -s "$B/" | grep -o '<div id="root"[^>]*>')"
echo "  head: $(curl -s "$B/" | grep -o '<link rel="canonical"[^>]*>\|<meta name="agent:[a-z]*"[^>]*>\|<meta name="description"[^>]*>' | tr '\n' ' ')"
echo
LIMIT=300 show "GET / Accept: text/markdown" -H 'Accept: text/markdown' "$B/"
LIMIT=300 show "GET /?format=markdown" "$B/?format=markdown"
echo "=== advertised documentation URLs"
curl -s "$B/" | grep -o 'name="agent:[a-z]*" content="[^"]*"' | sed 's/.*content="\(.*\)"/\1/' | sort -u | while read u; do printf '%s -> ' "$u"; curl -s -o /dev/null -w '%{http_code}\n' "$B$u"; done
echo
LIMIT=2000 show "GET /robots.txt" "$B/robots.txt"
LIMIT=800 show "GET /sitemap.xml" "$B/sitemap.xml"
LIMIT=800 show "GET /llms.txt" "$B/llms.txt"
LIMIT=120 show "GET /agents.md" "$B/agents.md"
LIMIT=0 show "GET /no-such/page/here/at-all (a real 404)" "$B/no-such/page/here/at-all"
echo "  data-page: $(curl -s "$B/no-such/page/here/at-all" | grep -o 'data-page="[^"]*"')"
LIMIT=0 show "GET /acme/common signed out (a module page: sign-in)" "$B/acme/common"
LIMIT=0 show "GET /tokens signed out (sign-in)" "$B/tokens"
LIMIT=0 show "GET /admin" "$B/admin"
LIMIT=0 show "GET /build/pages.json" "$B/build/pages.json"
LIMIT=0 show "GET /index.html" "$B/index.html"
LIMIT=0 show "GET /icon.svg" "$B/icon.svg"
LIMIT=0 show "GET /auth/sign-in (redirect)" "$B/auth/sign-in"
rm -f /tmp/readable-body.$$
