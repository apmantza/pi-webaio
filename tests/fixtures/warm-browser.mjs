/**
 * Preload (`--import`) that puts a warm browser into the built shared pool: a
 * stand-in whose open handle keeps Node running, as Chrome's process and pipes
 * do, until the pool closes it.
 */
const { getSharedBrowserPool } = await import(
	new URL("../../dist/src/browser-pool.js", import.meta.url).href
);
const alive = setInterval(() => {}, 1000);
getSharedBrowserPool().browsers.push({
	browser: { close: async () => clearInterval(alive) },
	pagesInUse: new Set(),
	pagesUsed: 0,
	closed: false,
});
