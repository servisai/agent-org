"use strict";
// Prints one JSON line: does the build start with `npm start`, and does it serve a web page?
// With --update: does it start on a database the deployed version has created?
const { startApp } = require("./index.js");

let previousStarted = false;
const upgradeFrom = process.argv.includes("--update")
  ? async () => {
      previousStarted = true;
    }
  : undefined;

startApp({ upgradeFrom })
  .then(async (app) => {
    await app.stop();
    return { started: true, html: /text\/html/i.test(app.contentType) && app.status < 400 };
  })
  .catch((err) => ({ started: false, html: false, previousStarted, error: String(err.message).slice(0, 1500) }))
  .then((result) => {
    console.log(`QA_PROBE ${JSON.stringify(result)}`);
    process.exit(0);
  });
