// The service managers agree on a held recovery without treating it as an ordinary crash.
// systemd's ExecCondition skips startup on 1–254; 255 remains an actual failure.
export const RECOVERY_HELD_EXIT = 78;
export const RECOVERY_FAILED_EXIT = 255;
export const systemdRecoveryCondition = (node, repo, home) =>
  `ExecCondition=${node} ${repo}/bin/dalan.mjs service recover --home ${home} --quiet`;
