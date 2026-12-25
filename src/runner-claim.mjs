// Which new claim of a job starts the work over, and which continues it.
//
// Dalan keeps one working copy of a job. Most workers edit in it: a hosted worker that lost its connection and resumes, takes
// its expired claim again, comes back after a question, or takes a job that was abandoned, finds its edits there and goes on.
// Such a claim takes the copy along.
// `dalan worker run` never edits in it. It starts every claim in a new, empty folder on its own computer and sends the whole
// change at the end. What an earlier claim left in Dalan's copy is then work that this run neither saw nor tested, so its claim
// starts from the pinned commit, and the old edits are set aside for the sender.
// The name under which the runner claims tells the two apart; an exact retry of a lost claim answer is no new claim.
export const runnerClaimant = worker => `worker-run-${worker}`;
export const startsOver = claim => !!claim && claim.claimant === runnerClaimant(claim.worker);
