#!/usr/bin/env node
'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { getDb, getConfig } = require('../core/db');
const { CredStore } = require('../core/creds');
const { jiraFetch } = require('../modules/jira');

const SESSION_DIR  = process.env.XDG_RUNTIME_DIR || `/tmp/.dev-agent-${os.userInfo().uid}`;
const SESSION_FILE = path.join(SESSION_DIR, 'session');

function promptMasked(prompt) {
  try {
    const cached = fs.readFileSync(SESSION_FILE, 'utf8');
    if (cached) { console.log('[session] Using cached passphrase.'); return Promise.resolve(cached); }
  } catch { /* no session */ }

  return new Promise((resolve) => {
    process.stdout.write(prompt);
    let val = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', function handler(ch) {
      if (ch === '\u0003') { process.stdout.write('\n'); process.exit(0); }
      if (ch === '\n' || ch === '\r') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', handler);
        process.stdout.write('\n');
        resolve(val);
      } else if (ch === '\u007f') {
        val = val.slice(0, -1);
      } else {
        val += ch;
        process.stdout.write('*');
      }
    });
  });
}

(async () => {
  const key = await promptMasked('Master passphrase: ');
  const creds = new CredStore(getDb(), key);

  const jiraUrl = creds.get('JIRA_URL');
  const email   = creds.get('JIRA_EMAIL');
  const project = getConfig('jira_project_key');
  const assignee = getConfig('jira_assignee_identity');

  console.log('\nJira URL:', jiraUrl);
  console.log('Email:', email);
  console.log('Project key:', project);
  console.log('Assignee:', assignee);

  console.log('\n--- API identity check (/rest/api/3/myself) ---');
  try {
    const me = await jiraFetch('GET', '/rest/api/3/myself', creds);
    console.log('  Account ID:', me.accountId);
    console.log('  Display name:', me.displayName);
    console.log('  Email:', me.emailAddress);
    console.log('  Active:', me.active);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Accessible projects ---');
  try {
    const r = await jiraFetch('GET', '/rest/api/3/project/search?maxResults=20', creds);
    const projects = r.values || [];
    if (!projects.length) console.log('  (none — token may lack project permissions)');
    for (const p of projects) console.log('  ' + p.key.padEnd(10) + p.name);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Direct project fetch: ' + project + ' ---');
  try {
    const p = await jiraFetch('GET', '/rest/api/3/project/' + project, creds);
    console.log('  Found:', p.key, '-', p.name);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  const printIssues = (r) => {
    console.log('  Count:', (r.issues || []).length);
    for (const i of (r.issues || [])) {
      const a = i.fields.assignee;
      const s = i.fields.status?.name || '?';
      console.log('  ' + i.key.padEnd(12) + s.padEnd(15) + (a?.emailAddress || a?.displayName || 'unassigned').padEnd(35) + i.fields.summary);
    }
  };

  console.log('\n--- Search: project only ---');
  try {
    const r = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
      jql: `project = "${project}" ORDER BY updated DESC`,
      maxResults: 5,
      fields: ['summary', 'status', 'assignee'],
    });
    printIssues(r);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Search: project + assignee (account ID) ---');
  try {
    const r = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
      jql: `project = "${project}" AND assignee = "${assignee}" ORDER BY updated DESC`,
      maxResults: 5,
      fields: ['summary', 'status', 'assignee'],
    });
    printIssues(r);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Search: project + assignee = currentUser() ---');
  try {
    const r = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
      jql: `project = "${project}" AND assignee = currentUser() ORDER BY updated DESC`,
      maxResults: 5,
      fields: ['summary', 'status', 'assignee'],
    });
    printIssues(r);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Search: project + assignee + status filter ---');
  try {
    const r = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
      jql: `project = "${project}" AND assignee = "${assignee}" AND status NOT IN ("Done","Closed","Resolved","ai_completed") ORDER BY updated DESC`,
      maxResults: 10,
      fields: ['summary', 'status', 'assignee', 'labels'],
    });
    printIssues(r);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Search: project + assignee + labels filter ---');
  try {
    const r = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
      jql: `project = "${project}" AND assignee = "${assignee}" AND labels NOT IN ("planner_completed") ORDER BY updated DESC`,
      maxResults: 10,
      fields: ['summary', 'status', 'assignee', 'labels'],
    });
    printIssues(r);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  console.log('\n--- Search: full agent JQL ---');
  try {
    const jql = [
      `project = "${project}"`,
      `assignee = "${assignee}"`,
      `status NOT IN ("Done","Closed","Resolved","ai_completed")`,
      `(labels is EMPTY OR labels NOT IN ("planner_completed"))`,
    ].join(' AND ') + ' ORDER BY priority ASC, updated DESC';
    console.log('  JQL:', jql);
    const r = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
      jql,
      maxResults: 10,
      fields: ['summary', 'status', 'assignee', 'labels'],
    });
    printIssues(r);
    if (r.warningMessages?.length) console.log('  Warnings:', r.warningMessages);
  } catch (e) { console.log('  Error:', e.message.slice(0, 500)); }

  process.exit(0);
})();
