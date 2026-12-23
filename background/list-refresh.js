// background/list-refresh.js
// Sieve — keeps the downloaded blocklists fresh.
//
// Each list used to have an alarm of its own, "every 24 hours" or "every 7
// days", and that was wrong in three ways:
//
//   - The Safety Shield re-created its alarm at every browser start, which
//     starts the 24 hours again. Someone who closes the browser at night never
//     reached the end of them, so their phishing and malware lists stayed as
//     old as the day they switched them on.
//   - Firefox forgets alarms when it closes, and the gambling and scam alarms
//     were only ever created on install. There they ran in the first session
//     and never again.
//   - A download that failed (a laptop opened on a train) waited for the next
//     turn of the alarm: a day, or a week for the gambling list.
//
// So one alarm looks every hour, and what decides is the list's AGE: when it was
// last downloaded, kept in storage. How often the browser is restarted no longer
// matters, and a failed download is tried again within the hour. Nearly every
// look costs one storage read and downloads nothing.

const ALARM = "sieveListRefresh";
const CHECK_MINUTES = 60;
// Not at the moment the browser opens, when it has enough to do.
const STARTUP_DELAY_MINUTES = 2;

const RETIRED_ALARMS = ["gamblingListRefresh", "fpScamListRefresh", "ssSafetyListRefresh"];

const lists = [];

/**
 * @param {object} list
 * @param {string} list.name          for the console
 * @param {string} list.updatedAtKey  storage.local key: ms of the last good download
 * @param {number} list.periodMs      how old it may get
 * @param {() => Promise<boolean>} list.isEnabled
 * @param {() => Promise<any>} list.refresh  downloads and applies; must keep the old list on failure
 */
export function registerList(list) {
  lists.push(list);
}

export function isDue(updatedAt, periodMs, now) {
  const at = Number(updatedAt) || 0;
  // A time in the future is a clock that has since been put right. Believing it
  // would stop the list updating until that day comes round again.
  return at <= 0 || at > now || now - at >= periodMs;
}

let running = null;

/** Refresh every list that is on and old enough. One at a time. */
export function refreshDueLists(now = Date.now()) {
  if (!running) {
    running = (async () => {
      const refreshed = [];
      for (const list of lists) {
        try {
          if (!(await list.isEnabled())) continue;
          const stored = await chrome.storage.local.get({ [list.updatedAtKey]: 0 });
          if (!isDue(stored[list.updatedAtKey], list.periodMs, now)) continue;
          await list.refresh();
          refreshed.push(list.name);
        } catch (err) {
          console.error(`[Sieve] refreshing the ${list.name} list failed:`, err);
        }
      }
      return refreshed;
    })().finally(() => {
      running = null;
    });
  }
  return running;
}

function schedule(delayInMinutes) {
  chrome.alarms.create(ALARM, { delayInMinutes, periodInMinutes: CHECK_MINUTES });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) refreshDueLists();
});

// Each blocker fetches its own list on install and update, so the first look
// can wait its hour.
chrome.runtime.onInstalled.addListener(() => {
  for (const name of RETIRED_ALARMS) Promise.resolve(chrome.alarms.clear?.(name)).catch(() => {});
  schedule(CHECK_MINUTES);
});
chrome.runtime.onStartup.addListener(() => schedule(STARTUP_DELAY_MINUTES));
