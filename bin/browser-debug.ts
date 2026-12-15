import { browserHelp, browserOptions, debugPage } from '../src/browser-debug.js';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(browserHelp);
} else {
  try {
    const result = await debugPage(browserOptions(args));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    // Playwright errors can include the full navigation URL and call log.
    const message = String(error.message).split('\n')[0].replace(/https?:\/\/\S+/gi, '[URL]');
    console.error(message, '\n' + browserHelp);
    process.exitCode = 1;
  }
}
