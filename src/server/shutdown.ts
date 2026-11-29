export function installShutdownHandler(cleanup: () => Promise<void>) {
  let shuttingDown = false;
  const trigger = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void cleanup()
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.on("SIGTERM", trigger);
  process.on("SIGINT", trigger);
}
