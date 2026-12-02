// Fill a device <select> from an enumerateDevices() list. Shared by the lobby
// (ui/prejoin.js) and the in-call control bar (ui/controls.js), which offer the same
// Camera / Microphone / Speaker pickers in different chrome and previously each kept
// their own near-identical copy of this.
//
// activeId is the deviceId to mark selected. For an INPUT that is the live track's
// device (see deviceOf); for an OUTPUT there is no track to read a sink from, so
// it is the persisted choice. "" marks nothing, which leaves the browser showing the
// first option — so a caller acting on the selection should read select.value rather
// than assume activeId is what the user sees.
//
// label ("Camera" / "Microphone" / "Speaker") supplies both the empty-list message and
// the fallback names: enumerateDevices only populates real labels once permission has
// been granted, so an unnamed device still gets "Camera 1" rather than a blank row.
//
// Sets select.disabled — true when there is nothing to choose, false otherwise. A
// caller with a companion control (the lobby's speaker Test button) should follow
// select.disabled rather than re-deriving emptiness.
export function fillDeviceSelect(select, list, activeId, label) {
  select.replaceChildren();
  if (list.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = `No ${label.toLowerCase()} found`;
    select.append(opt);
    select.disabled = true;
    return;
  }
  select.disabled = false;
  list.forEach((d, i) => {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label || `${label} ${i + 1}`;
    if (d.deviceId && d.deviceId === activeId) opt.selected = true;
    select.append(opt);
  });
}

// { id, label } for the device behind a live track, or { id: "", label: "" } with no
// track. The label is what lets a saved choice survive a deviceId change.
export function deviceOf(track) {
  if (!track) return { id: "", label: "" };
  const s = typeof track.getSettings === "function" ? track.getSettings() || {} : {};
  return { id: s.deviceId || "", label: track.label || "" };
}

// The deviceId in `list` that a saved { id, label } refers to: the same id if it is
// still listed, otherwise the device with the same name (browsers can re-issue ids
// between visits, and a Bluetooth headset's change of profile re-issues them mid-call),
// otherwise "". Labels are empty until permission is granted, so an unnamed list only
// ever matches by id.
export function findDevice(list, id, label) {
  if (!list || list.length === 0) return "";
  if (id && list.some((d) => d.deviceId === id)) return id;
  if (label) {
    const byName = list.find((d) => d.label && d.label === label && d.deviceId);
    if (byName) return byName.deviceId;
  }
  return "";
}

// The label of the listed device with this id, or "" (unknown, or no permission yet).
export function labelOf(list, id) {
  const d = id && list ? list.find((x) => x.deviceId === id) : null;
  return (d && d.label) || "";
}
