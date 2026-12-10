/**
 * 대단원 표시 순서 — 홈 목록·책·PDF·기출 PDF 가 같은 순서를 쓴다.
 *   가정의학 → 내과(소화기·순환기·호흡기·신장·내분비·혈액종양·감염·류마티스·신경)
 *   → 외과 총론 → 산과·부인과·소아과·정신과 → 나머지 과
 * taxonomy.json 은 분류(묶음)에만 쓰고, 보이는 순서는 여기 하나로 고정한다.
 */
export const DIVISION_ORDER = [
  "가정의학",
  "소화기",
  "심혈관",
  "호흡기",
  "신장, 비뇨기",
  "내분비",
  "혈액종양",
  "감염",
  "류마티스",
  "신경과",
  "외과 총론",
  "산과",
  "부인과",
  "소아과",
  "정신과",
  "안과",
  "이비인후과",
  "피부과",
  "정형외과",
  "응급의학",
];

const rank = new Map(DIVISION_ORDER.map((name, index) => [name, index]));

export function divisionRank(name) {
  return rank.has(name) ? rank.get(name) : DIVISION_ORDER.length;
}

export function compareDivisions(a, b) {
  const diff = divisionRank(a) - divisionRank(b);
  return diff !== 0 ? diff : String(a).localeCompare(String(b), "ko");
}
