export const SHOWN = "s.visibility = 'public' AND s.status IN ('unverified', 'verified')";
export const LATEST = `${SHOWN} AND s.id = (SELECT t.id FROM submissions t WHERE t.osu_id = s.osu_id AND t.visibility = 'public' AND t.status IN ('unverified', 'verified') ORDER BY t.created_at DESC, t.id DESC LIMIT 1)`;
