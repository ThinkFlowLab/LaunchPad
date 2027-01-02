import { loadConsole } from './console-page.mjs';
import { readConsoleScriptSync } from '../../dist/console/modules.js';

/** The console with shell.js, which draws the page chrome as it loads and so needs the header that index.html brings. */
export function loadConsoleShell(respond = async () => [200, {}]) {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/scope-picker.js', 'static/workbench.js', 'static/workspace.js'], respond);
  page.run(`document.createTextNode = text => element('span', text);
    this.ResizeObserver = class { observe() {} disconnect() {} };
    const header = document.createElement('header'), brand = element('div', 'launchpad', 'brand');
    brand.cloneNode = () => element('div', 'launchpad', 'brand');
    header.append(brand); $('tabs').parentElement.append(document.body); document.body.append(header, element('a', 'skip', 'skip-link'));`);
  page.run(readConsoleScriptSync('static/shell.js'));
  return page;
}
