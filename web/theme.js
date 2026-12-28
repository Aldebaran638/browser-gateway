// Applied before first paint so the stored theme never flashes.
(function () {
	try {
		var stored = localStorage.getItem("gw_theme");
		if (stored === "light" || stored === "dark") {
			document.documentElement.setAttribute("data-theme", stored);
		}
	} catch (err) {
		/* storage may be unavailable */
	}
})();
