/// <reference types="vite/client" />

// Runtime config written to /runtime/env.js by docker-entrypoint.sh.
interface Window {
  ENV?: Record<string, string | undefined>;
}
