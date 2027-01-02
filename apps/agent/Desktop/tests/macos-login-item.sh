#!/usr/bin/env bash
set -euo pipefail

# Registration belongs to the current bundle. Use a unique fixture identity so
# this test can never unregister an installed copy of the product.
id="org.example.agenttests.run$(uuidgen | tr -d '-')"
applications="$HOME/Applications"
mkdir -p "$applications"
bundle="$(mktemp -d "$applications/AgentLoginCheck.XXXXXXXX")"
trap 'rm -rf -- "$bundle"' EXIT
app="$bundle/Example.app/Contents"
mkdir -p "$app/MacOS"
cp -R "apps/agent/Desktop/tests/bin/Release/net10.0/$RID/." "$app/MacOS/"
cat > "$app/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$id</string>
<key>CFBundleExecutable</key><string>DesktopChecks</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
EOF
codesign --force --deep --sign - "$bundle/Example.app"
"$app/MacOS/DesktopChecks" --native-login-item
