#!/usr/bin/env node
'use strict';
const fs = require('fs');
const {validateState} = require('./state-lib');
const filename = process.argv[2];
if (!filename || process.argv.length !== 3) { console.error('Usage: node scripts/validate-state.js PATH_TO_JSON'); process.exit(2); }
try { validateState(JSON.parse(fs.readFileSync(filename, 'utf8'))); console.log('Valid FB Tool JSON schema: facebook_reel_stats'); }
catch (error) { console.error(error.message); process.exit(1); }
