# Disposable Ubuntu system-service pilot drills

This is an operator-assisted test, not an installer or a claim of successful VM qualification. Use a fresh throwaway Ubuntu 26.04.1 ext4 virtual machine with direct access to the hypervisor reset controls and the guest console. Snapshot it before setup, and again between destructive scenarios if you need to repeat different cuts. Do not copy a real Dalan account, store, release or user home into it. Do not use a production machine, a container, or a VM hosting other work.

The runner never calls a reboot, GRUB write, kernel uninstall, or gate transition. The operator drives those scenario actions in the isolated guest/hypervisor. The fixture checks virtual-machine status, rejects known real Dalan installs, and requires a root-owned machine-bound marker. The fixture directory's local files are receipts, not hardware measurements.

## Commands

From a checkout of the candidate in the guest, use one console and the same checkout throughout:

1. `sudo node scripts/system-service-pilot-drill.mjs setup` (about 1 minute). Type the guest's exact hostname at the console. This creates only the synthetic legacy account, the marked old path, a user writer/timer with linger enabled, and the root-bound journal. Make sure the writer produces ACK lines before the scenario.
2. `sudo node scripts/system-service-pilot-drill.mjs pin LOCAL-UNIQUE-INTENT-TOKEN` (seconds). Use a new ASCII token of at least 16 characters. This captures the ordinary running kernel's release/build ID plus the exact versioned installed kernel and initrd for comparison on the next cold boot. The restricted test menu entry must carry that token with `dalan_pilot.intent`, `dalan_pilot.entry=dalan-restricted` and `systemd.unit=dalan-restricted.target`.
3. `sudo node scripts/system-service-pilot-drill.mjs begin DRILL_ID` (seconds), then perform only that scenario. The command prints the exact expected result and owner-observed evidence fields. Before proceeding record which firmware was used, whether the menu and console were visible, and what the hypervisor interruption actually overlapped. Use guest/grub console recording for early-boot steps; don't substitute a guest log for firmware evidence.
4. After the action and any reboot, write a root-owned `/var/lib/dalan-pilot-drills/DRILL_ID/owner-observation.json` with a single-line `seen` description and the required evidence keys printed by `begin`. Set a key true only if actually witnessed. For recorded failure include `selectionSeconds`; for gate scenarios include `acksAtFence` (the durable synthetic writer's count when the gate shut). If you could not run a drill, leave it unfinished or explicitly mark `skipped: true`; neither can pass.
5. `sudo node scripts/system-service-pilot-drill.mjs record DRILL_ID` (seconds). It preserves the prior snapshot, the next boot journal and kernel evidence, and emits one JSON line with expected/seen and the result. A boot drill verifies a changed boot ID, all restricted-success scenarios compare the composite, and previously acknowledged entries must still be a prefix of the durable ledgers. Save each guest result set before reverting a checkpoint.
6. `sudo node scripts/system-service-pilot-drill.mjs summary` (seconds). Only a result journal with every named scenario passed exits zero. A skipped scenario or missing result is never counted as proof.

## Evidence to gather

| ID | Observe from the disposable machine | Working estimate |
| --- | --- | ---: |
| saved-entry-power-cut | Hypervisor cut during the save; next console shows restricted choice or first-entry fallback | 4–8 min |
| environment-damaged, environment-missing | Separately exercise corrupted and absent env blocks; the real generated menu chooses the first restricted entry | 3–5 min each |
| recorded-boot-failure | GRUB shows its menu, times out to restricted in at most ten seconds; record firmware/console type and observed timing | 4–6 min |
| kernel-update, pinned-kernel-removed | Update normally and confirm pinned bytes survive; in a separate disposable checkpoint, observe refusal when those bytes are actually absent | 5–20 min each |
| restricted-unit-closure | Enumerate active units and dependency pull-ins; exercise recovery console and real bus/activation paths, and record any non-allowlisted activation | 5–10 min |
| gate-stop-under-load | Prove the synthetic admitted writer acknowledged before the stop; attempts afterward do not increase the durable count | 2–4 min |
| failed-gate-socket, failed-gate-timer, failed-gate-manual-start | Exercise separately with the bad/missing ticket; prove attempted route, refusal and unchanged count | 2–3 min each |
| gate-stale-ticket | Obtain a real pass, then change the epoch; the previously passed ticket no longer authorizes an acknowledgement | 2–4 min |
| desktop-login-old-fenced | Make an interactive ordinary boot, sign into the synthetic owner, inspect both user units, lingering and unchanged history | 4–7 min |
| undo-precommit, undo-postcommit | Undo at each applicable transaction boundary, recording original unit settings and exactly one writer still owning acknowledged history | 5–10 min each |
| crash-during-recovery | Cut from the hypervisor during recovery, then observe that the next boot resumes the durable decision or holds both routes | 4–8 min |

The VM can establish the behavior of its own firmware, GRUB and systemd packages, not that another firmware has the same menu timing or persistence. A menu seen after the fact is not proof it was visible while recordfail was armed. An interrupted environment write is only witnessed if the timing was actually observed. A root-written operator observation is acceptable for this accident model; it is not attestation against a malicious operator.

At this checkpoint the runner and legacy fixture do not install the restricted GRUB entry, root coordinator, managed writer, ticket gate and socket/timer test fixture. Provide those from the named pilot implementation before running the related drills. The runner's selection/evidence checks do not substitute for that setup, and the absence of those components is not a pass.
