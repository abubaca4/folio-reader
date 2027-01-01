// npm publishes the offline setting to lifecycle scripts but may preserve its casing.
const offline = Object.entries(process.env).findLast(
  ([key, value]) => key.toLowerCase() === 'npm_config_offline' && value !== ''
);
if (offline?.[1].trim() === 'true') {
  console.error('npm audit requires registry access. Disable npm offline mode to run the audit.');
  process.exitCode = 1;
}
