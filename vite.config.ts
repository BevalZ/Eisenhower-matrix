import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  // The WebView gets its settings from IPC. It needs no build-time environment
  // variables or unprocessed files copied from a public directory.
  envPrefix: [],
  publicDir: false,
  clearScreen: false,
  build: { manifest: true },
  server: {
    port: 1420,
    strictPort: true,
    fs: {
      deny: [
        ".env", ".env.*", ".git/**", "**/.git/**", ".npmrc", ".netrc", ".claude.json",
        "*.{crt,pem,key,key.pub,p12,pfx,jks,keystore,mobileprovision}",
        "id_{rsa,ecdsa,ed25519,dsa}", "keystore.properties", "agent-bridge.json",
        "*.{db,sqlite,sqlite3}", "*.{db,sqlite,sqlite3}-*", "*.log",
      ],
    },
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
