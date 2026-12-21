# Dalan system-service pilot on Ubuntu

Design only. Target: Ubuntu 26.04.1, systemd 259, GRUB, initramfs-tools, AppArmor and ext4. The machine is a desktop and one bridge host. Schema remains **90**. We protect against accidents, not a hostile owner or administrator. The cold boot is required. An owner-created private bridge is allowed; it cannot be an enrolled bridge.

The rule is simple: one selected writer for acknowledged work. If we cannot prove which writer that is, hold all enrolled work. Do not select a backup because it is newer by timestamp, or because an old process answers on a familiar port.

## (a) Install and get the desktop back

**Two prerequisites before the administrator command:**
1. An administrator can reach the local GRUB/recovery console even when the desktop and SSH are unavailable. Verify console access and a working known-good boot entry. This closes the power-loss recovery problem.
2. The owner can identify the actual legacy bridge and every enrolled consumer and ingress route. Provide its effective unit, exact code version, canonical and overridden Store paths, T3 connectors, webhook sender and pending deliveries. The command checks that list against the machine and a recovery set. If something cannot be bound or drained, refuse before touching data. This closes the history-command and leftover-helper accidents.

One root command installs the restricted entry and gate, allocates the locked service account, stages replacement routing and escrow, and seals the transaction intent. It verifies the trusted release bytes. It does not depend on the owner shell staying alive. A repeated command for that same intent resumes it; a different intent conflicts. The owner needs no separate SELinux policy, immutable home, second machine or permanent root session. Fresh install has no legacy writer to migrate.

**Boot mechanism.** Install a root-owned GRUB entry with stable ID `dalan-restricted`, the qualified kernel/initrd and local root identity. Set `systemd.unit=dalan-restricted.target` for that entry. Use `GRUB_DEFAULT=saved`, regenerate the menu with `update-grub`, and persist `grub-set-default dalan-restricted`. Confirm the generated menu and writable saved-entry state before requesting a cold reboot. A one-time `grub-reboot` is not sufficient: a power cut after its first use could boot the desktop again. Prove the restricted selection on two cold boots. [Ubuntu grub-set-default](https://manpages.ubuntu.com/manpages/resolute/man8/grub-set-default.8.html) · [Ubuntu update-grub](https://manpages.ubuntu.com/manpages/resolute/man8/update-grub.8.html) · [systemd boot options](https://manpages.ubuntu.com/manpages/resolute/man7/kernel-command-line.7.html)

The restricted target starts the local volumes, root coordinator and recovery console only. It does not pull in ordinary user sessions, linger managers, cron, SSH or bridge launchers. A root-owned admission service performs an actual failing `ExecStart` on a missing or ambiguous ticket, unqualified boot or wrong Store identity. Every enrolled writer and socket/timer activation has both `Requires=` and `After=` on that service, including on the ordinary entry. A skipped `ConditionPathExists=` is not a hard refusal. The daemon still checks the selected epoch before admitting work. Keep the early check local; network reconciliation can run later with ingress closed. [systemd boot order](https://manpages.ubuntu.com/manpages/resolute/man7/bootup.7.html) · [systemd.unit](https://manpages.ubuntu.com/manpages/resolute/man5/systemd.unit.5.html)

The installed entry and journal remain restricted across power cuts until verified admission or a verified abort. Do not change the saved entry just because a copy finished. If an initramfs ticket check is used, read it after the real root is mounted, in the qualified `local-bottom` or `init-bottom` phase; it does not replace the installed systemd admission gate. A kernel or boot-entry change has to repeat qualification. [initramfs-tools](https://manpages.ubuntu.com/manpages/resolute/man7/initramfs-tools.7.html)

Before commit, a verified abort can restore the exact old selection and legitimately resume its route. After commit, resume only the committed generation. If repair cannot finish now, the recovery console offers **desktop only, bridge held**: keep the root journal, escrow and enrolled routes closed; boot the previously verified graphical target without enabling old bridge units or credentials. The permanent gate still applies. The owner can use the computer; no queued work is claimed until recovery proves the writer.

## (b) Copy, decide, recover

Root records the transaction, source and destination roots, current code/schema and UID, accepted job/claim/report and delivery high-water, and selected route epoch. Keep the journal and enrolled selection under root-controlled storage, apart from the user home. Publish each durable record by syncing new bytes, renaming within a qualified local ext4 mount and syncing its parent directory. A directory rename alone is not a transaction or proof of power-loss durability.

| Step | What may write |
|---|---|
| Preflight and intent | Only the old selected writer. Drain its acknowledged operations and preserve current leases and receipts. Unknown external effects block. |
| Cold boot | No old or new bridge writer. Verify the new kernel and exact restricted target; old descriptors and user managers are gone. |
| Capture and stage | Only offline maintenance copies. Capture Store/WAL, auth material, evidence, artifacts, and pending delivery/receipt state. Keep immutable escrow and build independent candidate inodes. Check every acknowledged effect and reference; no staged route can accept work. |
| Verify and commit | Prove the complete schema-90 projection and witness, quarantine old authoritative data, and durably select one current generation and ingress epoch. A crash before a proved commit can undo; a crash after commit can only follow that decision. |
| First admitted boot | Recheck the exact mounted roots, journal, ownership, package, transports and credentials. Reconcile pending deliveries before opening ingress. Resume claim IDs and epochs; expired leases follow existing expiry/requeue rules. |

The independent recovery witness must not be rewound with a whole-volume restore. If it cannot be read, or if the restored journal cannot be reconciled with it, do not open either route on the strength of a second file from the same restore. The managed source is local ext4, not a shared writable mount. Do not treat `ro` alone as proof of unchanged bytes; use write-blocked or immutable copies when read-only proof is required. [Linux ext4 documentation](https://docs.kernel.org/admin-guide/ext4.html) · [SQLite WAL](https://www.sqlite.org/wal.html)

| Accident | Why no acknowledged job is lost |
|---|---|
| A reboot or crash mid-move | The saved boot entry and durable gate survive the cut. A precommit restart restores only the proved old selection or holds. A postcommit restart checks the new selection and does not reopen old escrow. Neither partial copies nor a response from an old helper grants authority. |
| A backup or restore command from shell history | Before cold exclusion, changes in the actual old writer are included in the snapshot. Afterward the managed owner and root-controlled path keep old direct filesystem commands away from the enrolled Store. Managed restore takes the coordinator fence and needs the exact verified receipt and witness. An operation against a private old directory does not affect acknowledged managed work. |
| An old window, helper, timer or wake | The cold reboot ends inherited descriptors and connections. Regular units and ingress follow the enrolled epoch; stale hooks and credentials cannot claim. An arbitrary user-owned bridge, if started later, has no enrolled clients or authority. |

**Undo, in order.** (1) Close ingress and drain existing work. Select restricted boot and keep the transaction fence. (2) Verify current managed high-water, complete schema-90 projection and the pinned old reader. Copy the current acknowledged work, not the original pre-pilot snapshot. (3) Stage the recorded legacy paths and modes. In a restricted verifier as the owner UID, prove the specific package opens the staged Store, without a public endpoint or acknowledged effects. Stop the verifier. (4) Commit the legacy selector and ingress epoch, reconcile routes, then reboot still restricted and read it all back. (5) Only now open the exact legacy route and return the saved boot to normal. Keep the permanent admission gate. Before reverse commit resume verified managed authority or hold; after it resume verified legacy authority or hold. A newer schema with no complete compatible projection cannot use this undo. Undo of a fresh enrollment without a legacy generation is fenced export and disable.

## (c) What old releases see

The cutover moves the enrolled Store out of the owner's home. Leave a root-owned, unmistakable non-Store tombstone at each original path and remove retired credentials and unit bindings. At that unchanged path old code cannot open the former Store. That statement does **not** promise that a child in an owner-writable parent survives rename.

When the parent is renamed and the old path is recreated, the old copy may start an **empty private bridge**. It does not inherit acknowledged jobs, the managed socket, enrolled credentials, or a production registration. Every enrolled client, scheduled launcher and agent is pinned to the managed identity and endpoint with no discovery, old-port, old-home or default fallback. Dedicated ingress terminates only at the selected sidecar. Detect original path identity drift without opening the replacement database as root. Status says: **“The old path was recreated. It is a separate private bridge; enrolled clients still use the managed bridge.”** Failure to confirm the enrolled route warrants a hold, not that reassurance.

**VM gate.** On the exact target, rename the old path's parent, recreate its original name and start the pinned 0.9.95 with its default home. Verify the old copy can be private and empty, cannot receive traffic from any enrolled client/agent or the provider, cannot claim an enrolled job, and does not trigger a route fallback. Verify status and that the managed bridge still returns previously acknowledged work. Repeat after a cold boot. A nearby listening process or a friendly message alone is not proof.

## (d) Other systems and retained boundaries

The default for no-root and unqualified hosts remains the existing schema-90 user service. No new schema migration is implied by enrollment, and no systemd or AppArmor assumptions ship to macOS, WSL or remote/shared storage. This design intentionally supports the specified desktop with owner-writable legacy ancestors; those ancestors are not a qualification failure. Unbound production consumers, uncontrolled routes and absent recovery proof are.

AppArmor is defense in depth for installed units, not control of all owner shells. Verify it is active and the exact enforcing profiles are loaded. Scope the daemon and sidecars to their own data, socket and required executables. Never treat a named profile or a unit option as proof of host enforcement. [Ubuntu AppArmor guidance](https://documentation.ubuntu.com/security/security-features/privilege-restriction/apparmor/) · [systemd.exec](https://manpages.ubuntu.com/manpages/resolute/man5/systemd.exec.5.html)

## (e) Endpoints, handoff and backup

Use a locked service UID, managed data outside the owner home, and a root-owned runtime directory. Owner RPC and T3 use distinct local sockets; root binds the exact UID and enrolled identity, and the server checks peer credentials and operation scope. A socket group grants transport, not owner authority. Revoke T3 by withdrawing its grant and socket binding. Programs sharing the same UID cannot be distinguished by peer UID alone. [Unix peer credentials](https://man7.org/linux/man-pages/man7/unix.7.html)

Keep ordinary worker and wake APIs behind the dedicated TLS ingress. Close it before staging, bind the new wake epoch at commit, switch the upstream reference, revoke the old credential and verify old pushes cannot admit or claim. An uncertain provider switch stays closed and reconciles delivery; do not replay uncertain acknowledgments. Keep keys in the existing private protected service configuration and never copy them into a legacy environment or status. Jobs and repository checks do not inherit the owner socket or service credentials.

The owner requests backup/export via enrolled RPC. The scoped receipt names the recovery set without printing secrets. Restore uses independent console, selected receipt and compatible release under the cold coordinator and witness; it never accepts a path from shell history. Keep at least one verified detached recovery copy. Plan **15–45 minutes** on the first small host, not a measured guarantee. Check storage throughput and existing lease expiry before scheduling.

## Ordered build slices

1. Docs and bounded model. Verify old-path isolation, notice, undo, admitted/abort crash cuts, stale pushes and planted defects. SQLite fixture exercises live-connection history consistency, not cold boot.
2. Implement the test-only gated endpoint and owner/T3/worker admission. Verify exact peers, epoch, no discovery fallback, and distinct local/remote grants.
3. Install the boot/rescue gate on a disposable Ubuntu VM with a writable owner home. Qualify normal/restricted/fallback targets, console recovery, power cuts, and the exact private-bridge gate.
4. Stage same-schema Store, sidecars, complete artifacts, receipts and delivery state, with no authority flip. Test missing data, abrupt power loss and exact re-read.
5. Commit and verify one writer, staged provider switch, safe desktop return and exact old reader undo. Run all three accident drills, stop and roll forward or hold on ambiguous evidence. Do not deploy from this note.
