"use client";

import { useEffect } from "react";

function normalizedSignature(row: HTMLElement) {
  const pairs = [0, 1]
    .map((position) => {
      const courseSelect = row.querySelector<HTMLSelectElement>(`select[data-course-position="${position}"]`);
      const course = courseSelect?.value ?? "";
      const isSubstitution = courseSelect?.selectedOptions[0]?.dataset.substitution === "true";
      const teacher = row.querySelector<HTMLSelectElement>(`select[data-teacher-position="${position}"]`)?.value ?? "";
      return course ? `${course}:${isSubstitution ? teacher : ""}` : "";
    })
    .filter(Boolean)
    .sort();

  return pairs.join("|");
}

export function ScheduleChangeHighlighter() {
  useEffect(() => {
    function updateRow(row: HTMLElement) {
      row.classList.toggle("changed", normalizedSignature(row) !== (row.dataset.baselineSignature ?? ""));
    }

    function handleChange(event: Event) {
      const row = (event.target as Element).closest<HTMLElement>("[data-daily-schedule-row]");
      if (row) updateRow(row);
    }

    document.querySelectorAll<HTMLElement>("[data-daily-schedule-row]").forEach(updateRow);
    document.addEventListener("change", handleChange);

    return () => {
      document.removeEventListener("change", handleChange);
    };
  }, []);

  return null;
}
