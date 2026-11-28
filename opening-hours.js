// Fills the home page "Opening Hours" table from the hours set in the admin
// panel (Settings → Opening Hours), and lists any upcoming special dates
// (e.g. extra Christmas opening days). The table already in index.html stays
// as it is if the API can't be reached.
(function () {
    const API_BASE_URL = ["localhost", "127.0.0.1"].includes(window.location.hostname)
        ? window.location.origin
        : window.location.hostname.startsWith("test.")
        ? "https://api-test.bluebengal-carshalton.co.uk"
        : "https://api.bluebengal-carshalton.co.uk";

    const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first

    const tbody = document.getElementById("hoursTableBody");
    const specialWrap = document.getElementById("specialHours");
    if (!tbody) return;

    function formatTime(hhmm) {
        const [h, m] = hhmm.split(":").map(Number);
        const suffix = h >= 12 ? "pm" : "am";
        const hour12 = h % 12 === 0 ? 12 : h % 12;
        return `${String(hour12).padStart(2, "0")}:${String(m).padStart(2, "0")}${suffix}`;
    }

    function formatDate(dateStr) {
        const [y, m, d] = dateStr.split("-").map(Number);
        return new Date(y, m - 1, d).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
    }

    const hoursText = (h) => (h.isOpen ? `${formatTime(h.openTime)} - ${formatTime(h.closeTime)}` : "Closed");

    function cell(text) {
        const td = document.createElement("td");
        td.textContent = text;
        return td;
    }

    fetch(`${API_BASE_URL}/opening-hours`)
        .then((res) => res.json())
        .then((data) => {
            if (!data.success || !Array.isArray(data.weeklyHours) || data.weeklyHours.length !== 7) return;

            const byWeekday = new Map(data.weeklyHours.map((h) => [h.weekday, h]));
            const today = new Date().getDay();
            tbody.innerHTML = "";
            for (const weekday of DISPLAY_ORDER) {
                const h = byWeekday.get(weekday);
                if (!h) continue;
                const tr = document.createElement("tr");
                if (weekday === today) tr.className = "hours-today";
                tr.append(cell(WEEKDAY_NAMES[weekday]), cell(hoursText(h)));
                tbody.appendChild(tr);
            }

            const special = data.specialHours || [];
            if (specialWrap && special.length) {
                const list = specialWrap.querySelector("ul");
                list.innerHTML = "";
                for (const s of special) {
                    const li = document.createElement("li");
                    const date = document.createElement("strong");
                    date.textContent = formatDate(s.date);
                    li.append(date, document.createTextNode(`: ${hoursText(s)}${s.note ? ` (${s.note})` : ""}`));
                    list.appendChild(li);
                }
                specialWrap.hidden = false;
            }
        })
        .catch((err) => console.error("Could not load opening hours.", err));
})();
