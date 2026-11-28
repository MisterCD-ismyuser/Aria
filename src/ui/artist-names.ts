export function primaryArtistName(value: unknown): string {
  const text = String(value || "Unknown Artist").trim();
  const lower = text.toLowerCase();
  const separators = [
    ";", " feat. ", " ft. ", " featuring ", " & ", " vs. ", " vs ",
    " / ", " — ", " - ", " as ",
  ];
  let cut = text.length;
  for (const sep of separators) {
    const index = lower.indexOf(sep);
    if (index >= 0 && index < cut) cut = index;
  }
  const comma = lower.indexOf(",");
  if (comma >= 0 && comma < cut) cut = comma;
  return text.slice(0, cut).trim() || "Unknown Artist";
}

export function primaryArtistKey(value: unknown): string {
  return primaryArtistName(value).toLowerCase();
}
