// The line that names a job to a person: the first line of its text that says something. A brief often opens with a heading
// such as "Objective:", which names no job.
const LABEL = /^(?:#+\s*)?[*_]*[A-Za-z]+(?: [A-Za-z]+){0,2}[*_]*:[*_]*$/;
export function jobTitle(brief) {
  const lines = String(brief ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  return lines.find(line => !LABEL.test(line)) ?? lines[0] ?? '';
}
