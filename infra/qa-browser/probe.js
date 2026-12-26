"use strict";
// Prints one JSON line: does the build start with `npm start`, and does it serve a web page?
const { startApp } = require("./index.js");

startApp()
  .then(async (app) => {
    await app.stop();
    return { started: true, html: /text\/html/i.test(app.contentType) && app.status < 400 };
  })
  .catch((err) => ({ started: false, html: false, error: String(err.message).slice(0, 1500) }))
  .then((result) => {
    console.log(`QA_PROBE ${JSON.stringify(result)}`);
    process.exit(0);
  });
