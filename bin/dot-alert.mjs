#!/usr/bin/env node
// Send one ntfy alert through the bridge's configured publisher (~/.config/dot-bridge/alerts.env),
// so scheduled agents can alert the owner without handling the notification token themselves.
// Usage: dalan-alert "title" "message"
import { publishAlert } from '../src/alerts.mjs';
const args = process.argv.slice(2);
const [title, message] = args;
if (args.length !== 2 || !title.trim() || !message.trim()) { console.error('usage: dalan-alert TITLE MESSAGE'); process.exit(2); }
try {
  await publishAlert(title, message, () => {}, { requirePublisher: true });
} catch (error) {
  console.error('Delivery unconfirmed; do not assume repeating this alert is deduplicated.');
  throw error;
}
console.log('sent');
