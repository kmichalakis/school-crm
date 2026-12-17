"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { WeekDay } from "@prisma/client";
import { sendSystemEmail, type EmailSendResult } from "@/lib/email";
import { dateInputValue, isAllowedSchoolDate, isWeekdayDate, isWithinSchoolYear } from "@/lib/school-calendar";
import { formatDateInput, dateToWeekDay } from "@/lib/school-time";
import { prisma } from "@/lib/prisma";
import { studentParents } from "@/lib/family";
import { hourLabel } from "@/lib/report-helpers";
import { parseSessionToken, sessionCookieName } from "@/lib/session";
import { cookies } from "next/headers";

function attendanceDate(dateValue: string) {
  return new Date(`${dateValue}T00:00:00.000Z`);
}

function text(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

async function requireAdmin() {
  const cookieStore = await cookies();
  const session = parseSessionToken(cookieStore.get(sessionCookieName)?.value);

  if (!session || session.role !== "ADMIN" || session.mustChangePassword) {
    redirect("/");
  }

  return session;
}

function finishScheduleAction(classId: string, date: string, message: string, type: "success" | "error" = "success"): never {
  const params = new URLSearchParams({
    classId,
    date,
    notice: message,
    noticeType: type
  });

  redirect(`/schedule?${params.toString()}`);
}

type ScheduleChangeEntry = {
  courseId: string;
  courseName: string;
  isNoCourse: boolean;
  teacherId: string | null;
  teacherName: string;
};

function teacherFullName(teacher: { name: string; surname: string } | null | undefined) {
  return teacher ? `${teacher.surname} ${teacher.name}` : "";
}

function scheduleSignature(entries: ScheduleChangeEntry[]) {
  return entries
    .filter((entry) => !entry.isNoCourse)
    .map((entry) => `${entry.courseId}:${entry.teacherId ?? ""}`)
    .sort()
    .join("|");
}

function dateLabel(dateValue: string) {
  return new Intl.DateTimeFormat("el-GR", {
    dateStyle: "full",
    timeZone: "Europe/Athens"
  }).format(new Date(`${dateValue}T12:00:00`));
}

function describeScheduleChange(hour: number, entries: ScheduleChangeEntry[]) {
  const visibleEntries = entries.filter((entry) => !entry.isNoCourse);

  if (visibleEntries.length === 0) {
    return `Την ${hourLabel(hour)} δεν θα γίνει μάθημα.${hour === 1 ? " Οι μαθητές μπορούν να έρθουν τη 2η ώρα χωρίς απουσία." : ""}`;
  }

  if (visibleEntries.length === 1) {
    const [entry] = visibleEntries;
    return `Την ${hourLabel(hour)} θα γίνει το μάθημα ${entry.courseName}${entry.teacherName ? ` από ${entry.teacherName}` : ""}.`;
  }

  const lessons = visibleEntries
    .map((entry) => `${entry.courseName}${entry.teacherName ? ` από ${entry.teacherName}` : ""}`)
    .join(", ");
  return `Την ${hourLabel(hour)} θα γίνουν τα μαθήματα ${lessons}.`;
}

async function notifyParentsForScheduleChanges(classId: string, className: string, date: string, changes: string[], isWeeklySchedule: boolean) {
  if (changes.length === 0) {
    return { failed: 0, sent: 0, total: 0, unsent: 0, failureKind: undefined as EmailSendResult["failureKind"], subject: "", body: "" };
  }

  const students = await prisma.student.findMany({
    where: { classId },
    include: { parent: true, secondParent: true }
  });
  const recipients = Array.from(
    new Map(
      students
        .flatMap(studentParents)
        .filter((parent) => Boolean(parent.email.trim()))
        .map((parent) => [parent.email.trim().toLowerCase(), parent.email.trim()])
    ).values()
  );

  let sent = 0;
  let failed = 0;
  let failureKind: EmailSendResult["failureKind"];
  const subject = `Αλλαγή προγράμματος ${className} - ${dateLabel(date)}`;
  const body = [
    "Αγαπητέ/ή γονέα/κηδεμόνα,",
    "",
    isWeeklySchedule
      ? `Σας ενημερώνουμε ότι το πρόγραμμα για το τμήμα ${className} την ${dateLabel(date)} επανήλθε στο εβδομαδιαίο πρόγραμμα.`
      : `Σας ενημερώνουμε ότι υπάρχει αλλαγμένο πρόγραμμα για το τμήμα ${className} την ${dateLabel(date)}.`,
    "Μπορείτε να δείτε το πλήρες πρόγραμμα στην πλατφόρμα.",
    "",
    "Σύντομη περιγραφή αλλαγών:",
    ...changes.map((change) => `- ${change}`),
    "",
    "Με εκτίμηση,",
    "1ο Πρότυπο Γυμνάσιο Μυτιλήνης"
  ].join("\n");

  for (const email of recipients) {
    const result = await sendSystemEmail(email, subject, body);
    if (result.sent) {
      sent += 1;
    } else {
      failed += 1;
      failureKind = result.failureKind ?? failureKind;
      if (result.failureKind && !["recipient", "other"].includes(result.failureKind)) break;
    }
  }

  return { failed, sent, total: recipients.length, unsent: recipients.length - sent - failed, failureKind, subject, body };
}

function emailFailureNotice(kind: EmailSendResult["failureKind"]) {
  switch (kind) {
    case "quota": return "Ο πάροχος email περιόρισε προσωρινά τις αποστολές. Δοκιμάστε αργότερα.";
    case "authentication": return "Αποτυχία σύνδεσης στο email αποστολέα. Ελέγξτε τις ρυθμίσεις του.";
    case "connection": return "Πρόβλημα σύνδεσης με τον πάροχο email.";
    case "configuration": return "Λείπουν οι ρυθμίσεις αποστολής email.";
    default: return "";
  }
}

async function notifyScreenManagerForScheduleChanges(className: string, date: string, changes: string[], isWeeklySchedule: boolean, resend = false) {
  if (changes.length === 0 && !resend) return { status: "disabled" as const, failureKind: undefined as EmailSendResult["failureKind"], subject: "", body: "" };

  const setting = await prisma.schoolSetting.findUnique({ where: { id: "school" } });
  const email = setting?.screenManagerEmail?.trim();
  if (!email) return { status: "disabled" as const, failureKind: undefined as EmailSendResult["failureKind"], subject: "", body: "" };

  const subject = `${resend ? "Πρόγραμμα" : "Αλλαγή προγράμματος"} ${className} - ${dateLabel(date)}`;
  const body = [
    resend
      ? `Τρέχον πρόγραμμα για το τμήμα ${className} την ${dateLabel(date)}.`
      : isWeeklySchedule
      ? `Το πρόγραμμα για το τμήμα ${className} την ${dateLabel(date)} επανήλθε στο εβδομαδιαίο πρόγραμμα.`
      : `Προσωρινή αλλαγή προγράμματος για το τμήμα ${className} την ${dateLabel(date)}.`,
    "",
    ...changes.map((change) => `- ${change}`),
    "",
    "Το πλήρες πρόγραμμα είναι διαθέσιμο στην πλατφόρμα."
  ].join("\n");
  const result = await sendSystemEmail(email, subject, body);
  return { status: result.sent ? "sent" as const : "failed" as const, failureKind: result.failureKind, subject, body };
}

export type ScheduleActionFeedback = {
  notice: string;
  noticeType: "success" | "error";
  previews: Array<{ label: string; subject: string; body: string }>;
};

async function nextNoCourseAa(classId: string) {
  const baseAa = "KENO";
  const existingCourses = await prisma.course.findMany({
    where: {
      classId,
      aa: {
        startsWith: baseAa
      }
    },
    select: { aa: true }
  });
  const existingAas = new Set(existingCourses.map((course) => course.aa));

  if (!existingAas.has(baseAa)) {
    return baseAa;
  }

  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${baseAa}-${index}`;
    if (!existingAas.has(candidate)) {
      return candidate;
    }
  }

  return `${baseAa}-${Date.now()}`;
}

async function ensureNoCourse(classId: string) {
  const existingNoCourse = await prisma.course.findFirst({
    where: {
      classId,
      OR: [{ isNoCourse: true }, { name: "ΚΕΝΟ" }]
    },
    orderBy: { createdAt: "asc" }
  });

  if (existingNoCourse) {
    return prisma.course.update({
      where: { id: existingNoCourse.id },
      data: { isNoCourse: true },
      include: {
        teachers: {
          include: {
            teacher: true
          }
        }
      }
    });
  }

  return prisma.course.create({
    data: {
      aa: await nextNoCourseAa(classId),
      classId,
      name: "ΚΕΝΟ",
      isNoCourse: true
    },
    include: {
      teachers: {
        include: {
          teacher: true
        }
      }
    }
  });
}

async function nextSubstitutionAa(classId: string) {
  const baseAa = "ANAPL";
  const existingCourses = await prisma.course.findMany({
    where: {
      classId,
      aa: {
        startsWith: baseAa
      }
    },
    select: { aa: true }
  });
  const existingAas = new Set(existingCourses.map((course) => course.aa));

  if (!existingAas.has(baseAa)) {
    return baseAa;
  }

  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${baseAa}-${index}`;
    if (!existingAas.has(candidate)) {
      return candidate;
    }
  }

  return `${baseAa}-${Date.now()}`;
}

async function ensureSubstitutionCourse(classId: string) {
  const existingSubstitutionCourse = await prisma.course.findFirst({
    where: {
      classId,
      OR: [{ isSubstitution: true }, { name: "ΑΝΑΠΛΗΡΩΣΗ" }]
    },
    orderBy: { createdAt: "asc" }
  });

  if (existingSubstitutionCourse) {
    return prisma.course.update({
      where: { id: existingSubstitutionCourse.id },
      data: { isSubstitution: true },
      include: {
        teachers: {
          include: {
            teacher: true
          }
        }
      }
    });
  }

  return prisma.course.create({
    data: {
      aa: await nextSubstitutionAa(classId),
      classId,
      name: "ΑΝΑΠΛΗΡΩΣΗ",
      isSubstitution: true
    },
    include: {
      teachers: {
        include: {
          teacher: true
        }
      }
    }
  });
}

export async function saveDailyScheduleAction(formData: FormData) {
  await requireAdmin();
  const classId = text(formData, "classId");
  const date = text(formData, "date");
  const notifyScreenManagerOnly = formData.get("notifyScreenManagerOnly") === "on";
  const day = dateToWeekDay(date) as WeekDay | null;

  if (!classId || !date || !day) {
    finishScheduleAction(classId, date, "Επιλέξτε έγκυρη εργάσιμη ημερομηνία.", "error");
  }

  const classRecord = await prisma.class.findUnique({
    where: { id: classId },
    include: {
      schoolYear: {
        include: {
          calendarDays: true
        }
      }
    }
  });

  if (!classRecord) {
    finishScheduleAction(classId, date, "Το τμήμα δεν βρέθηκε.", "error");
  }

  const today = formatDateInput(new Date());
  if (date < today) {
    finishScheduleAction(classId, date, "Οι έκτακτες αλλαγές προγράμματος γίνονται μόνο για σήμερα ή επόμενες ημέρες.", "error");
  }

  const bounds = {
    startsOn: dateInputValue(classRecord.schoolYear.startsOn),
    endsOn: dateInputValue(classRecord.schoolYear.endsOn)
  };
  const calendarExceptions = classRecord.schoolYear.calendarDays.map((calendarDay) => ({
    date: dateInputValue(calendarDay.date),
    isWorkingDay: calendarDay.isWorkingDay
  }));

  if (!isAllowedSchoolDate(date, bounds, calendarExceptions)) {
    finishScheduleAction(classId, date, "Η ημερομηνία είναι αργία, Σαββατοκύριακο ή εκτός σχολικού έτους.", "error");
  }

  const selectedCourseIdsByHour = new Map<number, string[]>();
  const selectedTeacherIdsByHourPosition = new Map<string, string>();
  const allCourseIds = new Set<string>();
  const allSelectedTeacherIds = new Set<string>();

  for (let hour = 1; hour <= 7; hour += 1) {
    const courseIds = [text(formData, `hour-${hour}-course-0`), text(formData, `hour-${hour}-course-1`)].filter(Boolean);
    const uniqueCourseIds = Array.from(new Set(courseIds));

    if (uniqueCourseIds.length > 2) {
      finishScheduleAction(classId, date, "Μπορούν να οριστούν μέχρι δύο μαθήματα ανά ώρα.", "error");
    }

    selectedCourseIdsByHour.set(hour, uniqueCourseIds);
    [0, 1].forEach((position) => {
      const teacherId = text(formData, `hour-${hour}-teacher-${position}`);
      if (teacherId) {
        selectedTeacherIdsByHourPosition.set(`${hour}-${position}`, teacherId);
        allSelectedTeacherIds.add(teacherId);
      }
    });
    for (const courseId of uniqueCourseIds) {
      allCourseIds.add(courseId);
    }
  }

  const courses = await prisma.course.findMany({
    where: { id: { in: Array.from(allCourseIds) } },
    include: {
      teachers: {
        include: {
          teacher: true
        }
      }
    }
  });
  const courseById = new Map(courses.map((course) => [course.id, course]));

  for (const courseId of allCourseIds) {
    const course = courseById.get(courseId);
    if (!course || course.classId !== classId || course.isNoCourse) {
      finishScheduleAction(classId, date, "Όλα τα μαθήματα πρέπει να ανήκουν στο επιλεγμένο τμήμα.", "error");
    }
  }

  const [noCourse, substitutionCourse] = await Promise.all([ensureNoCourse(classId), ensureSubstitutionCourse(classId)]);
  courseById.set(substitutionCourse.id, substitutionCourse);
  courseById.set(noCourse.id, noCourse);
  const [selectedTeachers, weeklySlots] = await Promise.all([
    prisma.teacher.findMany({
      where: { id: { in: Array.from(allSelectedTeacherIds) } }
    }),
    prisma.scheduleSlot.findMany({
      where: { classId, day },
      include: {
        course: {
          include: {
            teachers: {
              include: {
                teacher: true
              }
            }
          }
        }
      },
      orderBy: [{ hour: "asc" }, { course: { name: "asc" } }]
    })
  ]);
  const teacherById = new Map(selectedTeachers.map((teacher) => [teacher.id, teacher]));
  const weeklyEntriesByHour = new Map<number, ScheduleChangeEntry[]>();
  for (const slot of weeklySlots) {
    const teacher = slot.course.teachers[0]?.teacher ?? null;
    weeklyEntriesByHour.set(slot.hour, [
      ...(weeklyEntriesByHour.get(slot.hour) ?? []),
      {
        courseId: slot.courseId,
        courseName: slot.course.name,
        isNoCourse: slot.course.isNoCourse,
        teacherId: teacher?.id ?? null,
        teacherName: teacherFullName(teacher)
      }
    ]);
  }

  const existingSheets = await prisma.attendanceSheet.findMany({
    where: {
      classId,
      date: attendanceDate(date)
    },
    include: {
      absences: true,
      course: true,
      courses: { include: { course: true } }
    }
  });

  const scheduleChangeDescriptions: string[] = [];
  const existingSheetsByHour = new Map(existingSheets.map((sheet) => [sheet.hour, sheet]));
  const hoursToUpdate: number[] = [];
  let isWeeklySchedule = true;

  for (let hour = 1; hour <= 7; hour += 1) {
    const selectedCourseIds = selectedCourseIdsByHour.get(hour) ?? [];
    const effectiveCourseIds = selectedCourseIds.length > 0 ? selectedCourseIds : [noCourse.id];
    const selectedCourses = effectiveCourseIds.map((courseId) => courseById.get(courseId) ?? noCourse);
    const selectedEntries = selectedCourses.map((course, position) => {
      const selectedTeacherId = selectedTeacherIdsByHourPosition.get(`${hour}-${position}`);
      const teacher = course.isSubstitution
        ? selectedTeacherId
          ? teacherById.get(selectedTeacherId)
          : null
        : (course.teachers[0]?.teacher ?? null);

      if (course.isSubstitution && selectedTeacherId && !teacher) {
        finishScheduleAction(classId, date, "Ο εκπαιδευτικός αναπλήρωσης δεν βρέθηκε.", "error");
      }

      return {
        courseId: course.id,
        courseName: course.name,
        isNoCourse: course.isNoCourse,
        teacherId: teacher?.id ?? null,
        teacherName: teacherFullName(teacher)
      };
    });

    const selectedSignature = scheduleSignature(selectedEntries);
    const weeklySignature = scheduleSignature(weeklyEntriesByHour.get(hour) ?? []);
    if (selectedSignature !== weeklySignature) isWeeklySchedule = false;

    const previousSheet = existingSheetsByHour.get(hour);
    const previousSignature = previousSheet
      ? scheduleSignature(
          previousSheet.courses.length > 0
            ? previousSheet.courses.map((entry) => ({
                courseId: entry.courseId,
                courseName: entry.course.name,
                isNoCourse: entry.course.isNoCourse,
                teacherId: entry.teacherId ?? courseById.get(entry.courseId)?.teachers[0]?.teacher.id ?? null,
                teacherName: ""
              }))
            : [{
                courseId: previousSheet.courseId,
                courseName: previousSheet.course.name,
                isNoCourse: previousSheet.course.isNoCourse,
                teacherId: courseById.get(previousSheet.courseId)?.teachers[0]?.teacher.id ?? null,
                teacherName: ""
              }]
        )
      : weeklySignature;

    if (selectedSignature !== previousSignature) {
      const hasAttendanceData = previousSheet && (
        previousSheet.absences.length > 0 ||
        (Boolean(previousSheet.signedAt) && !previousSheet.course.isNoCourse) ||
        previousSheet.courses.some((entry) => Boolean(entry.signedAt) && !entry.course.isNoCourse)
      );
      if (hasAttendanceData) {
        finishScheduleAction(classId, date, `Δεν μπορεί να αλλάξει η ${hourLabel(hour)}: υπάρχουν ήδη απουσίες ή υπογραφή.`, "error");
      }
      hoursToUpdate.push(hour);
    }

    if (selectedSignature !== weeklySignature || selectedSignature !== previousSignature) {
      scheduleChangeDescriptions.push(describeScheduleChange(hour, selectedEntries));
    }
  }

  if (hoursToUpdate.length === 0) {
    finishScheduleAction(classId, date, "Δεν εντοπίστηκαν νέες αλλαγές στο ημερήσιο πρόγραμμα.");
  }

  if (notifyScreenManagerOnly) {
    const setting = await prisma.schoolSetting.findUnique({ where: { id: "school" } });
    if (!setting?.screenManagerEmail?.trim()) {
      finishScheduleAction(classId, date, "Ορίστε πρώτα email διαχειριστή οθόνης στη Διαχείριση σχολείου.", "error");
    }
  }

  const now = new Date();

  await prisma.$transaction(async (tx) => {
    for (const hour of hoursToUpdate) {
      const selectedCourseIds = selectedCourseIdsByHour.get(hour) ?? [];
      const effectiveCourseIds = selectedCourseIds.length > 0 ? selectedCourseIds : [noCourse.id];
      const selectedCourses = effectiveCourseIds.map((courseId) => courseById.get(courseId) ?? noCourse);
      const isNoCourseHour = selectedCourses.every((course) => course.isNoCourse);
      const selectedCourseTeachers = await Promise.all(
        selectedCourses.map(async (course, position) => {
          const selectedTeacherId = selectedTeacherIdsByHourPosition.get(`${hour}-${position}`);
          if (course.isSubstitution) {
            if (!selectedTeacherId) return null;

            const teacher = await tx.teacher.findUnique({ where: { id: selectedTeacherId } });
            if (!teacher) {
              finishScheduleAction(classId, date, "Ο εκπαιδευτικός αναπλήρωσης δεν βρέθηκε.", "error");
            }
            return teacher;
          }

          return course.teachers[0]?.teacher ?? null;
        })
      );
      const teacherNames = Array.from(
        new Set(selectedCourseTeachers.flatMap((teacher) => teacher ? [`${teacher.name} ${teacher.surname}`] : []))
      );
      const sheet = await tx.attendanceSheet.upsert({
        where: {
          classId_date_hour: {
            classId,
            date: attendanceDate(date),
            hour
          }
        },
        update: {
          courseId: selectedCourses[0].id,
          day,
          teacherName: isNoCourseHour ? "ΚΕΝΟ" : teacherNames.join(" / "),
          savedAt: now,
          signedAt: isNoCourseHour ? now : null,
          signedByTeacherId: null
        },
        create: {
          classId,
          courseId: selectedCourses[0].id,
          date: attendanceDate(date),
          day,
          hour,
          teacherName: isNoCourseHour ? "ΚΕΝΟ" : teacherNames.join(" / "),
          savedAt: now,
          signedAt: isNoCourseHour ? now : null,
          signedByTeacherId: null
        }
      });

      await tx.attendanceSheetCourse.deleteMany({ where: { sheetId: sheet.id } });
      await tx.attendanceSheetCourse.createMany({
        data: selectedCourses.map((course, position) => ({
          sheetId: sheet.id,
          courseId: course.id,
          teacherId: selectedCourseTeachers[position]?.id ?? null,
          position,
          signedAt: course.isNoCourse ? now : null
        }))
      });
    }
  });

  const [emailResult, screenManagerEmailResult] = await Promise.all([
    notifyScreenManagerOnly
      ? Promise.resolve({ sent: 0, total: 0, failed: 0, unsent: 0, failureKind: undefined as EmailSendResult["failureKind"], subject: "", body: "" })
      : notifyParentsForScheduleChanges(classId, classRecord.name, date, scheduleChangeDescriptions, isWeeklySchedule),
    notifyScreenManagerForScheduleChanges(classRecord.name, date, scheduleChangeDescriptions, isWeeklySchedule)
  ]);

  revalidatePath("/schedule");
  revalidatePath("/");
  revalidatePath("/teacher");
  revalidatePath("/pending");
  revalidatePath("/parent");

  return {
    notice: `Το ημερήσιο πρόγραμμα αποθηκεύτηκε. Email γονέων: ${notifyScreenManagerOnly ? "δεν στάλθηκαν (κατ' επιλογή)" : `${emailResult.sent}/${emailResult.total}${emailResult.failed > 0 ? `, αποτυχίες: ${emailResult.failed}` : ""}${emailResult.unsent > 0 ? `, δεν επιχειρήθηκαν: ${emailResult.unsent}` : ""}`}. Διαχειριστής οθόνης: ${screenManagerEmailResult.status === "sent" ? "το email στάλθηκε" : screenManagerEmailResult.status === "failed" ? "αποτυχία αποστολής email" : "δεν έχει οριστεί email"}.${emailResult.failed > 0 || screenManagerEmailResult.status === "failed" ? ` ${emailFailureNotice(emailResult.failureKind ?? screenManagerEmailResult.failureKind)}` : ""}`,
    noticeType: emailResult.failed > 0 || screenManagerEmailResult.status === "failed" ? "error" as const : "success" as const,
    previews: [
      ...(!notifyScreenManagerOnly && emailResult.sent > 0 ? [{ label: `Γονείς (${emailResult.sent}/${emailResult.total})`, subject: emailResult.subject, body: emailResult.body }] : []),
      ...(screenManagerEmailResult.status === "sent" ? [{ label: "Διαχειριστής οθόνης", subject: screenManagerEmailResult.subject, body: screenManagerEmailResult.body }] : [])
    ]
  };
}

async function resendCurrentScheduleToScreenManager(formData: FormData): Promise<ScheduleActionFeedback> {
  await requireAdmin();
  const classId = text(formData, "classId");
  const date = text(formData, "date");
  const day = dateToWeekDay(date) as WeekDay | null;
  if (!classId || !date || !day) {
    finishScheduleAction(classId, date, "Επιλέξτε έγκυρη εργάσιμη ημερομηνία.", "error");
  }

  const classRecord = await prisma.class.findUnique({
    where: { id: classId },
    include: { schoolYear: { include: { calendarDays: true } } }
  });
  if (!classRecord) {
    finishScheduleAction(classId, date, "Το τμήμα δεν βρέθηκε.", "error");
  }

  const bounds = {
    startsOn: dateInputValue(classRecord.schoolYear.startsOn),
    endsOn: dateInputValue(classRecord.schoolYear.endsOn)
  };
  const exceptions = classRecord.schoolYear.calendarDays.map((calendarDay) => ({
    date: dateInputValue(calendarDay.date),
    isWorkingDay: calendarDay.isWorkingDay
  }));
  if (date < formatDateInput(new Date()) || !isAllowedSchoolDate(date, bounds, exceptions)) {
    finishScheduleAction(classId, date, "Η ημερομηνία δεν είναι διαθέσιμη για αποστολή προγράμματος.", "error");
  }

  const setting = await prisma.schoolSetting.findUnique({ where: { id: "school" } });
  if (!setting?.screenManagerEmail?.trim()) {
    finishScheduleAction(classId, date, "Ορίστε πρώτα email διαχειριστή οθόνης στη Διαχείριση σχολείου.", "error");
  }

  const [weeklySlots, dailySheets] = await Promise.all([
    prisma.scheduleSlot.findMany({
      where: { classId, day },
      include: { course: { include: { teachers: { include: { teacher: true } } } } }
    }),
    prisma.attendanceSheet.findMany({
      where: { classId, date: attendanceDate(date) },
      include: {
        course: { include: { teachers: { include: { teacher: true } } } },
        courses: { include: { teacher: true, course: { include: { teachers: { include: { teacher: true } } } } } }
      }
    })
  ]);
  const sheetsByHour = new Map(dailySheets.map((sheet) => [sheet.hour, sheet]));
  const descriptions = Array.from({ length: 7 }, (_, index) => {
    const hour = index + 1;
    const sheet = sheetsByHour.get(hour);
    const entries = sheet
      ? (sheet.courses.length > 0 ? sheet.courses : [{ course: sheet.course, teacher: null }]).map((entry) => {
          const teacher = entry.teacher ?? (entry.course.isSubstitution ? null : entry.course.teachers[0]?.teacher);
          return {
            courseId: entry.course.id,
            courseName: entry.course.name,
            isNoCourse: entry.course.isNoCourse,
            teacherId: teacher?.id ?? null,
            teacherName: teacherFullName(teacher)
          };
        })
      : weeklySlots.filter((slot) => slot.hour === hour).map((slot) => {
          const teacher = slot.course.teachers[0]?.teacher;
          return {
            courseId: slot.courseId,
            courseName: slot.course.name,
            isNoCourse: slot.course.isNoCourse,
            teacherId: teacher?.id ?? null,
            teacherName: teacherFullName(teacher)
          };
        });
    return describeScheduleChange(hour, entries);
  });
  const result = await notifyScreenManagerForScheduleChanges(classRecord.name, date, descriptions, false, true);
  return {
    notice: result.status === "sent"
      ? "Το τρέχον πρόγραμμα στάλθηκε ξανά στον διαχειριστή οθόνης."
      : `Δεν στάλθηκε το πρόγραμμα στον διαχειριστή οθόνης. ${emailFailureNotice(result.failureKind)}`.trim(),
    noticeType: result.status === "sent" ? "success" : "error",
    previews: result.status === "sent" ? [{ label: "Διαχειριστής οθόνης", subject: result.subject, body: result.body }] : []
  };
}

export async function submitScheduleAction(_previous: ScheduleActionFeedback | null, formData: FormData): Promise<ScheduleActionFeedback> {
  if (text(formData, "intent") === "resendScreenManager") {
    return resendCurrentScheduleToScreenManager(formData);
  }
  return saveDailyScheduleAction(formData);
}

export async function toggleScheduleHolidayAction(formData: FormData) {
  await requireAdmin();
  const classId = text(formData, "classId");
  const date = text(formData, "date");
  const isHoliday = formData.get("isHoliday") === "on";

  if (!classId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    finishScheduleAction(classId, date, "Επιλέξτε έγκυρη ημερομηνία.", "error");
  }

  const classRecord = await prisma.class.findUnique({
    where: { id: classId },
    include: { schoolYear: true }
  });

  if (!classRecord) {
    finishScheduleAction(classId, date, "Το τμήμα δεν βρέθηκε.", "error");
  }

  const bounds = {
    startsOn: dateInputValue(classRecord.schoolYear.startsOn),
    endsOn: dateInputValue(classRecord.schoolYear.endsOn)
  };

  if (!isWithinSchoolYear(date, bounds) || !isWeekdayDate(date)) {
    finishScheduleAction(classId, date, "Οι αργίες από το πρόγραμμα ορίζονται μόνο για καθημερινές μέσα στο σχολικό έτος.", "error");
  }

  const calendarDate = attendanceDate(date);
  if (isHoliday) {
    await prisma.schoolCalendarDay.upsert({
      where: {
        schoolYearId_date: {
          schoolYearId: classRecord.schoolYearId,
          date: calendarDate
        }
      },
      update: {
        isWorkingDay: false,
        note: "Αργία από το πρόγραμμα"
      },
      create: {
        schoolYearId: classRecord.schoolYearId,
        date: calendarDate,
        isWorkingDay: false,
        note: "Αργία από το πρόγραμμα"
      }
    });
  } else {
    await prisma.schoolCalendarDay.deleteMany({
      where: {
        schoolYearId: classRecord.schoolYearId,
        date: calendarDate,
        isWorkingDay: false
      }
    });
  }

  revalidatePath("/schedule");
  revalidatePath("/");
  revalidatePath("/teacher");
  revalidatePath("/pending");
  revalidatePath("/print");
  finishScheduleAction(classId, date, isHoliday ? "Η ημερομηνία ορίστηκε ως αργία." : "Η ημερομηνία ορίστηκε ως εργάσιμη.");
}
