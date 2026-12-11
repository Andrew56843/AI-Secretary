import assert from "node:assert/strict";
import test from "node:test";
import {
  extractDeterministicSchedulePolicy,
  hasConflictingCalendarName,
  inferRequestedStartDateTime,
  resolveCalendarAvailabilityMode
} from "./google-calendar.js";

test("a repeated caller name blocks a conflicting CREATE, including an invented surname and copied read-back", () => {
  const transcript = [
    "User: Мужская стрижка. Меня зовут Андрей.",
    "Assi: Стрижка для Андрея Чина, время подтверждаете?",
    "User: Имя Андрей.",
    "Assi: Уточните, записать имя как «Андрич»?",
    "User: Андрей.",
    "Assi: Имя записал как «Андрич», подтверждаете запись на завтра?",
    "User: Да."
  ].join("\n");
  const action = { action: "CREATE", customerName: "Андрей", title: "Мужская стрижка" } as const;
  assert.equal(hasConflictingCalendarName(action, transcript), false);
  assert.equal(hasConflictingCalendarName({ ...action, customerName: "Андрич" }, transcript), true);
  assert.equal(hasConflictingCalendarName({ ...action, customerName: "Андрей Чина" }, transcript), true);
  assert.equal(hasConflictingCalendarName({ ...action, title: "Андрич: стрижка" }, transcript), true);
  assert.equal(hasConflictingCalendarName({ ...action, reason: "Стрижка, Андрич" }, transcript), true);
  for (const other of ["CANCEL", "RESCHEDULE", "FIND_SLOTS", "FIND_APPOINTMENTS"] as const) {
    assert.equal(hasConflictingCalendarName({ action: other, customerName: "Андрич" }, transcript), false);
  }
});

test("only explicit consistent caller turns count as corrections, never assistant echoes or a bare yes", () => {
  const action = { action: "CREATE", customerName: "Мария" } as const;
  assert.equal(hasConflictingCalendarName(action, "User: Меня зовут Ольга.\nAssi: Имя Ольга?\nUser: Да."), false);
  assert.equal(hasConflictingCalendarName(action, "User: Меня зовут Ольга.\nUser: Имя Мария."), false);
  assert.equal(hasConflictingCalendarName(action, "Caller: Имя: Ольга.\r\nКлиент: Нет, имя Ольга!"), true);
  assert.equal(hasConflictingCalendarName({ action: "CREATE" }, "User: Имя Ольга.\nUser: Имя Ольга."), false);
});

test("name checks preserve other attendees, spelling, explicitly given surnames and rare names", () => {
  const intro = "User: Меня зовут Алли.\nUser: Имя Алли.\n";
  for (const detail of ["Запишите сына.", "Нас двое.", "Запись для Анны.", "По буквам: А, н, н, а.", "А-н-н-а."]) {
    assert.equal(hasConflictingCalendarName({ action: "CREATE", customerName: "Анна" }, intro + "User: " + detail), false);
  }
  assert.equal(hasConflictingCalendarName({ action: "CREATE", customerName: "Алли" }, intro), false);
  assert.equal(hasConflictingCalendarName(
    { action: "CREATE", customerName: "Анна-Мария Петрова" },
    "User: Меня зовут Анна-Мария Петрова.\nUser: Имя Анна-Мария.\nUser: Имя Анна-Мария."
  ), false);
  assert.equal(hasConflictingCalendarName(
    { action: "CREATE", customerName: "Артем" },
    "User: Меня зовут Артём.\nUser: Имя Артем."
  ), false);
});

test("extracts a customer gap when the duration is written before 'between appointments'", () => {
  const policy = extractDeterministicSchedulePolicy(
    "Мы работаем с 9 утра до 19:00. Мастер хочет отдохнуть 15 минут между записями."
  );

  assert.equal(policy.gapMinutes, 15);
  assert.deepEqual(policy.workingHours[0], {
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    date: null,
    start: "09:00",
    end: "19:00",
    label: "working hours"
  });
});

test("recovers an exact requested time from recent caller turns", () => {
  const requested = inferRequestedStartDateTime(
    {
      action: "FIND_SLOTS",
      rangeStartDateTime: "2026-08-15T09:00:00+03:00",
      rangeEndDateTime: "2026-08-15T19:00:00+03:00",
      durationMinutes: 30,
      limit: 3
    },
    [
      "User: Да, на завтра на 10 утра.",
      "Assi: Какая услуга нужна?",
      "User: Мужская."
    ].join("\n")
  );

  assert.equal(requested, "2026-08-15T10:00:00+03:00");
});

test("uses the explicit tool argument before transcript inference", () => {
  const requested = inferRequestedStartDateTime(
    {
      action: "FIND_SLOTS",
      requestedStartDateTime: "2026-08-15T10:30:00+03:00",
      rangeStartDateTime: "2026-08-15T09:00:00+03:00",
      rangeEndDateTime: "2026-08-15T19:00:00+03:00"
    },
    "User: А можно в 10:00?"
  );

  assert.equal(requested, "2026-08-15T10:30:00+03:00");
});

test("treats resource bookings as exclusive by default", () => {
  assert.equal(resolveCalendarAvailabilityMode({ action: "CREATE" }), "EXCLUSIVE");
});

test("allows scenario events such as orders to run in parallel", () => {
  assert.equal(
    resolveCalendarAvailabilityMode({ action: "CREATE", availabilityMode: "PARALLEL" }),
    "PARALLEL"
  );
});

test("preserves the availability mode when a parallel event is moved", () => {
  assert.equal(
    resolveCalendarAvailabilityMode(
      { action: "RESCHEDULE", availabilityMode: "EXCLUSIVE" },
      {
        transparency: "transparent",
        extendedProperties: { private: { callsecAvailabilityMode: "PARALLEL" } }
      }
    ),
    "PARALLEL"
  );
});
