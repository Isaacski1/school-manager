import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const settingsSource = fs.readFileSync(
  new URL("../pages/admin/SystemSettings.tsx", import.meta.url),
  "utf8",
);

const sectionBetween = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing section start: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing section end: ${endMarker}`);
  return source.slice(start, end);
};

test("adding a subject applies to the whole class group", () => {
  const addSection = sectionBetween(
    settingsSource,
    "const handleAddSubject",
    "const handleDeleteSubject",
  );
  assert.match(addSection, /getGroupClassIds\(selectedClassId\)/);
  assert.match(addSection, /db\.addSubject\(classId,/);
});

test("renaming a subject applies only to the selected class", () => {
  const editSection = sectionBetween(
    settingsSource,
    "const saveEditSubject",
    "// --- Danger Zone Handler ---",
  );
  assert.doesNotMatch(editSection, /getGroupClassIds/);
  assert.match(editSection, /db\.updateSubject\(\s*selectedClassId,/);
});

test("deleting a subject applies only to the selected class", () => {
  const deleteSection = sectionBetween(
    settingsSource,
    "const confirmDeleteSubject",
    "const startEditSubject",
  );
  assert.doesNotMatch(deleteSection, /getGroupClassIds/);
  assert.match(deleteSection, /db\.deleteSubject\(selectedClassId,/);
});
