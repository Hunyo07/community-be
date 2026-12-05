import fs from "node:fs";
import path from "node:path";
import { pool } from "../config/db.js";

import { sendAccountStatusEmail } from "../config/mailer.js";
import { emitRealtimeEvent } from "../realtime/socket.js";
import { PERMISSIONS } from "../rbac/roles.js";
import { isBarangayAdmin, isCityWideAdmin } from "../utils/barangayScope.js";
import { assertKnownBarangay } from "../utils/knownBarangay.js";
import { logAudit } from "../utils/auditLogger.js";
import { hashPassword } from "../utils/password.js";
import { PASSWORD_POLICY_MESSAGE, isValidAccountPassword } from "../utils/passwordPolicy.js";
import {
  calculateAge,
  formatPreciseAge,
  toDateOnlyString,
} from "../utils/age.js";
import { assertEmail, assertPersonName } from "../utils/personName.js";
import { formatResidentName } from "../utils/residentName.js";
import {
  formatBeneficiaryStatus,
  formatResidentAddress,
  normalizeResidentProfileFields,
} from "../utils/residentProfile.js";

// This controller manages resident account operations on the backend.
// It validates input, stores resident data, and sends real-time updates after changes.

const residentSelectColumns = `ra.id, ra.first_name, ra.middle_name, ra.last_name, ra.email, ra.contact_number,
  ra.barangay, ra.purok_sitio, ra.street_address, ra.birth_date, ra.age, ra.gender, ra.civil_status,
  ra.nationality, ra.household_status, ra.selfie_id_image, ra.role, ra.verification_status,
  ra.account_status, ra.status, ra.created_at,
  (SELECT COUNT(*) FROM service_beneficiaries sb
    WHERE sb.resident_id = ra.id AND sb.status = 'Served') AS served_programs`;

// Converts a database resident row into the camelCase shape the frontend expects.
const mapResident = (resident) => {
  const birthDate = toDateOnlyString(resident.birth_date);
  const liveAge = calculateAge(birthDate);
  const servedPrograms = Number(resident.served_programs || 0);

  return {
    id: `RES-${String(resident.id).padStart(4, "0")}`,
    rawId: resident.id,
    name: formatResidentName(
      resident.first_name,
      resident.middle_name,
      resident.last_name,
    ),
    firstName: resident.first_name,
    middleName: resident.middle_name || "",
    lastName: resident.last_name,
    email: resident.email,
    contact: resident.contact_number || resident.email,
    contactNumber: resident.contact_number || "",
    barangay: resident.barangay,
    purokSitio: resident.purok_sitio || "",
    streetAddress: resident.street_address || "",
    address: formatResidentAddress({
      streetAddress: resident.street_address,
      purokSitio: resident.purok_sitio,
      barangay: resident.barangay,
    }),
    birthDate,
    age: liveAge ?? resident.age ?? null,
    preciseAge: formatPreciseAge(birthDate),
    gender: resident.gender || "Unspecified",
    civilStatus: resident.civil_status || "Unspecified",
    nationality: resident.nationality || "",
    householdStatus: resident.household_status || "Unspecified",
    servedPrograms,
    beneficiaryStatus: formatBeneficiaryStatus(servedPrograms),
    hasSelfieId: Boolean(resident.selfie_id_image),
    verificationStatus: resident.verification_status || resident.status,
    accountStatus:
      resident.account_status ||
      (resident.status === "Inactive" ? "Inactive" : "Active"),
    status: resident.verification_status || resident.status,
    role: resident.role,
    createdAt: resident.created_at,
  };
};

const allowedVerificationStatuses = [
  "Pending",
  "Needs Correction",
  "Verified",
  "Rejected",
];
const allowedAccountStatuses = ["Active", "Inactive"];
// Labels staff can attach when a registration is rejected or needs correction.
// These must match the verification checklist on the residents review screen.
const verificationCheckLabels = [
  "Name matches the valid ID",
  "Address or barangay is correct",
  "Birthdate or age is consistent",
  "Resident face is visible",
  "ID details are readable",
  "Selfie matches the ID holder",
  "Email address looks valid",
  "No duplicate resident account found",
];

// Keeps only known checklist labels, in the order staff sent them.
const normalizeFailedChecks = (value) => {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(verificationCheckLabels);
  const seen = new Set();
  return value.flatMap((item) => {
    const label = typeof item === "string" ? item.trim() : "";
    if (!label || !allowed.has(label) || seen.has(label)) return [];
    seen.add(label);
    return [label];
  });
};

// Builds the in-app notice from the decision, the staff description, and failed tags.
const decisionNotice = (summary, reason, failedChecks) => {
  const parts = [summary];
  const detail = String(reason || "").trim();
  if (detail) {
    parts.push(
      `Description: ${/[.!?]$/.test(detail) ? detail : `${detail}.`}`,
    );
  }
  if (failedChecks.length) {
    parts.push(`Items that did not pass: ${failedChecks.join("; ")}.`);
  }
  return parts.join(" ");
};

// City-wide admins see every barangay. A barangay admin stays in their own.
// Barangay staff stay scoped unless they were granted residents:view_all.
const canViewAllResidents = (user) => {
  if (isCityWideAdmin(user)) return true;
  if (isBarangayAdmin(user)) return false;
  return (
    user?.role !== "barangay_staff" ||
    user.permissions?.includes(PERMISSIONS.RESIDENTS_VIEW_ALL)
  );
};

// Builds a SQL WHERE clause that scopes resident queries to the user's barangay.
const getResidentScope = (user, tableAlias = "") => {
  if (canViewAllResidents(user)) {
    return { clause: "", values: [] };
  }

  const prefix = tableAlias ? `${tableAlias}.` : "";
  return {
    clause: `${prefix}barangay = ?`,
    values: [user?.barangay || ""],
  };
};

// Loads one resident by id and maps it for API responses.
const getResidentById = async (id) => {
  const [rows] = await pool.execute(
    `SELECT ${residentSelectColumns}
     FROM resident_accounts ra
     WHERE ra.id = ?`,
    [id],
  );

  return rows[0] ? mapResident(rows[0]) : null;
};

const ensureResidentAccess = (resident, user) => {
  if (!resident) return false;
  return canViewAllResidents(user) || resident.barangay === user?.barangay;
};

const applyResidentWriteScope = (payload, user) => {
  if (canViewAllResidents(user)) return payload;
  return { ...payload, barangay: user?.barangay || payload.barangay };
};

// Validates and normalizes create/update fields for a resident account.
const normalizeResidentPayload = (body, existing = {}) => {
  const firstName = String(body.firstName ?? existing.firstName ?? "").trim();
  const lastName = String(body.lastName ?? existing.lastName ?? "").trim();
  const email = String(body.email ?? existing.email ?? "").trim();
  const barangay = String(body.barangay ?? existing.barangay ?? "").trim();
  const birthDate =
    body.birthDate === ""
      ? null
      : (body.birthDate ?? existing.birthDate ?? null);

  if (!firstName || !lastName || !email || !barangay || !birthDate) {
    throw Object.assign(
      new Error(
        "First name, last name, email, barangay, and birthdate are required",
      ),
      { statusCode: 400 },
    );
  }

  const payload = {
    firstName: assertPersonName(firstName, "First name"),
    middleName: assertPersonName(
      body.middleName !== undefined ? body.middleName : existing.middleName,
      "Middle name",
      { required: false },
    ),
    lastName: assertPersonName(lastName, "Last name"),
    email: assertEmail(email),
    barangay,
    birthDate,
    ...normalizeResidentProfileFields(body, existing),
    verificationStatus:
      body.verificationStatus ??
      body.status ??
      existing.verificationStatus ??
      existing.status ??
      "Pending",
    accountStatus: body.accountStatus ?? existing.accountStatus ?? "Inactive",
    password: body.password || "",
  };
  payload.age = payload.birthDate
    ? calculateAge(payload.birthDate)
    : body.age === "" || body.age === undefined
      ? (existing.age ?? null)
      : Number(body.age);

  if (payload.age === null || payload.age < 0 || payload.age > 120) {
    throw Object.assign(
      new Error("Birthdate must produce a valid resident age"),
      { statusCode: 400 },
    );
  }

  if (
    payload.age !== null &&
    (!Number.isInteger(payload.age) || payload.age < 0)
  ) {
    throw Object.assign(new Error("Age must be a valid number"), {
      statusCode: 400,
    });
  }

  if (!allowedVerificationStatuses.includes(payload.verificationStatus)) {
    throw Object.assign(new Error("Invalid resident verification status"), {
      statusCode: 400,
    });
  }

  if (!allowedAccountStatuses.includes(payload.accountStatus)) {
    throw Object.assign(new Error("Invalid resident account status"), {
      statusCode: 400,
    });
  }

  if (payload.verificationStatus !== "Verified") {
    payload.accountStatus = "Inactive";
  }

  if (payload.password && !isValidAccountPassword(payload.password)) {
    throw Object.assign(new Error(PASSWORD_POLICY_MESSAGE), { statusCode: 400 });
  }

  return payload;
};

// Lists residents visible to the current user, newest first.
export const getResidents = async (req, res, next) => {
  try {
    const scope = getResidentScope(req.user, "ra");
    const where = scope.clause ? `WHERE ${scope.clause}` : "";
    const [residents] = await pool.execute(
      `SELECT ${residentSelectColumns}
       FROM resident_accounts ra
       ${where}
       ORDER BY ra.created_at DESC`,
      scope.values,
    );

    return res.json({ data: residents.map(mapResident) });
  } catch (error) {
    return next(error);
  }
};

// Creates a resident account, optionally storing an uploaded selfie-with-ID file.
export const createResident = async (req, res, next) => {
  try {
    const payload = normalizeResidentPayload(
      applyResidentWriteScope(req.body, req.user),
    );
    payload.barangay = await assertKnownBarangay(payload.barangay);
    const passwordHash = hashPassword(payload.password || "Resident@123");

    const [result] = await pool.execute(
      `INSERT INTO resident_accounts
        (first_name, middle_name, last_name, email, contact_number, barangay, purok_sitio, street_address, birth_date, age, gender, civil_status, nationality, household_status, password_hash, selfie_id_image, verification_status, account_status, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        payload.firstName,
        payload.middleName,
        payload.lastName,
        payload.email,
        payload.contactNumber,
        payload.barangay,
        payload.purokSitio,
        payload.streetAddress,
        payload.birthDate,
        payload.age,
        payload.gender,
        payload.civilStatus,
        payload.nationality,
        payload.householdStatus,
        passwordHash,
        req.file?.path || null,
        payload.verificationStatus,
        payload.accountStatus,
        payload.verificationStatus === "Verified"
          ? payload.accountStatus
          : payload.verificationStatus,
      ],
    );

    const resident = await getResidentById(result.insertId);

    await logAudit({
      user: req.user,
      action: "residents.create",
      entityType: "resident_accounts",
      entityId: result.insertId,
      details: {
        ...payload,
        password: payload.password ? "provided" : "default",
        hasSelfieId: Boolean(req.file),
      },
    });
    emitRealtimeEvent("residents:changed", {
      action: "created",
      data: resident,
    });
    emitRealtimeEvent("dashboard:changed", { reason: "resident-created" });

    return res.status(201).json({ data: resident });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY")
      return res
        .status(409)
        .json({ message: "A resident account already exists for this email" });
    return next(error);
  }
};

// Updates an existing resident's profile fields, password, or selfie image.
export const updateResident = async (req, res, next) => {
  try {
    const existing = await getResidentById(req.params.id);
    if (!existing)
      return res.status(404).json({ message: "Resident not found" });
    if (!ensureResidentAccess(existing, req.user)) {
      return res
        .status(403)
        .json({
          message: "You can only manage residents in your assigned barangay",
        });
    }

    const payload = applyResidentWriteScope(
      normalizeResidentPayload(req.body, existing),
      req.user,
    );
    payload.barangay = await assertKnownBarangay(payload.barangay);
    const values = [
      payload.firstName,
      payload.middleName,
      payload.lastName,
      payload.email,
      payload.contactNumber,
      payload.barangay,
      payload.purokSitio,
      payload.streetAddress,
      payload.birthDate,
      payload.age,
      payload.gender,
      payload.civilStatus,
      payload.nationality,
      payload.householdStatus,
      payload.verificationStatus,
      payload.accountStatus,
      payload.verificationStatus === "Verified"
        ? payload.accountStatus
        : payload.verificationStatus,
    ];
    let passwordSql = "";
    let selfieSql = "";

    if (payload.password) {
      passwordSql = ", password_hash = ?";
      values.push(hashPassword(payload.password));
    }

    if (req.file) {
      selfieSql = ", selfie_id_image = ?";
      values.push(req.file.path);
    }

    values.push(req.params.id);

    await pool.execute(
      `UPDATE resident_accounts
       SET first_name = ?, middle_name = ?, last_name = ?, email = ?, contact_number = ?, barangay = ?, purok_sitio = ?, street_address = ?, birth_date = ?, age = ?, gender = ?, civil_status = ?, nationality = ?, household_status = ?, verification_status = ?, account_status = ?, status = ?${passwordSql}${selfieSql}
       WHERE id = ?`,
      values,
    );

    const resident = await getResidentById(req.params.id);

    await logAudit({
      user: req.user,
      action: "residents.update",
      entityType: "resident_accounts",
      entityId: req.params.id,
      details: {
        ...payload,
        password: payload.password ? "changed" : "unchanged",
        selfieIdChanged: Boolean(req.file),
      },
    });
    emitRealtimeEvent("residents:changed", {
      action: "updated",
      data: resident,
    });
    emitRealtimeEvent("dashboard:changed", { reason: "resident-updated" });

    return res.json({ data: resident });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY")
      return res
        .status(409)
        .json({ message: "A resident account already exists for this email" });
    return next(error);
  }
};

// Returns the signed-in resident's own profile (self-service read).
export const getMyResidentProfile = async (req, res, next) => {
  try {
    if (req.user?.accountType !== "resident") {
      return res
        .status(403)
        .json({ message: "Only residents can access this profile" });
    }

    const resident = await getResidentById(req.user.id);
    if (!resident)
      return res.status(404).json({ message: "Resident profile not found" });
    return res.json({ data: resident });
  } catch (error) {
    return next(error);
  }
};

// Lets a resident update limited profile fields without changing verification status.
export const updateMyResidentProfile = async (req, res, next) => {
  try {
    if (req.user?.accountType !== "resident") {
      return res
        .status(403)
        .json({ message: "Only residents can update this profile" });
    }

    const existing = await getResidentById(req.user.id);
    if (!existing)
      return res.status(404).json({ message: "Resident profile not found" });

    const payload = normalizeResidentPayload(
      {
        ...req.body,
        email: existing.email,
        barangay: existing.barangay,
        verificationStatus: existing.verificationStatus,
        accountStatus: existing.accountStatus,
      },
      existing,
    );
    payload.barangay = await assertKnownBarangay(payload.barangay);

    await pool.execute(
      `UPDATE resident_accounts
       SET first_name = ?, middle_name = ?, last_name = ?, contact_number = ?, purok_sitio = ?, street_address = ?, birth_date = ?, age = ?, gender = ?, civil_status = ?, nationality = ?, household_status = ?
       WHERE id = ?`,
      [
        payload.firstName,
        payload.middleName,
        payload.lastName,
        payload.contactNumber,
        payload.purokSitio,
        payload.streetAddress,
        payload.birthDate,
        payload.age,
        payload.gender,
        payload.civilStatus,
        payload.nationality,
        payload.householdStatus,
        req.user.id,
      ],
    );

    const resident = await getResidentById(req.user.id);

    await logAudit({
      user: req.user,
      action: "profile.update",
      entityType: "resident_accounts",
      entityId: req.user.id,
      details: {
        firstName: payload.firstName,
        middleName: payload.middleName,
        lastName: payload.lastName,
        contactNumber: payload.contactNumber,
        purokSitio: payload.purokSitio,
        streetAddress: payload.streetAddress,
        birthDate: payload.birthDate,
        gender: payload.gender,
        civilStatus: payload.civilStatus,
        nationality: payload.nationality,
        householdStatus: payload.householdStatus,
      },
    });
    emitRealtimeEvent("residents:changed", {
      action: "profile-updated",
      data: resident,
    });

    return res.json({ data: resident });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY")
      return res
        .status(409)
        .json({ message: "A resident account already exists for this email" });
    return next(error);
  }
};

// Updates verification or account status and notifies the resident by email when needed.
export const updateResidentStatus = async (req, res, next) => {
  try {
    const {
      status,
      verificationStatus,
      accountStatus,
      reason = "",
      failedChecks: requestedFailedChecks = [],
    } = req.body;
    const failedChecks = normalizeFailedChecks(requestedFailedChecks);
    const requestedVerificationStatus =
      verificationStatus ||
      (allowedVerificationStatuses.includes(status) ? status : null);
    const requestedAccountStatus =
      accountStatus ||
      (allowedAccountStatuses.includes(status) ? status : null);

    if (!requestedVerificationStatus && !requestedAccountStatus) {
      return res
        .status(400)
        .json({ message: "Invalid resident status update" });
    }

    const existing = await getResidentById(req.params.id);
    if (!existing)
      return res.status(404).json({ message: "Resident not found" });
    if (!ensureResidentAccess(existing, req.user)) {
      return res
        .status(403)
        .json({
          message: "You can only verify residents in your assigned barangay",
        });
    }

    const nextVerificationStatus =
      requestedVerificationStatus || existing.verificationStatus;
    let nextAccountStatus = requestedAccountStatus || existing.accountStatus;

    if (!allowedVerificationStatuses.includes(nextVerificationStatus)) {
      return res
        .status(400)
        .json({ message: "Invalid resident verification status" });
    }

    if (!allowedAccountStatuses.includes(nextAccountStatus)) {
      return res
        .status(400)
        .json({ message: "Invalid resident account status" });
    }

    if (nextVerificationStatus !== "Verified") {
      nextAccountStatus = "Inactive";
    }

    // Standalone activate/deactivate is only for verified residents.
    // Verification decisions may still send accountStatus (e.g. Inactive on reject).
    if (
      requestedAccountStatus &&
      !requestedVerificationStatus &&
      existing.verificationStatus !== "Verified"
    ) {
      return res
        .status(400)
        .json({
          message: "Only verified residents can be activated or deactivated",
        });
    }

    const legacyStatus =
      nextVerificationStatus === "Verified"
        ? nextAccountStatus
        : nextVerificationStatus;
    const [result] = await pool.execute(
      "UPDATE resident_accounts SET verification_status = ?, account_status = ?, status = ? WHERE id = ?",
      [nextVerificationStatus, nextAccountStatus, legacyStatus, req.params.id],
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: "Resident not found" });
    }

    const resident = await getResidentById(req.params.id);
    const shouldEmailResident = Boolean(
      requestedVerificationStatus || requestedAccountStatus,
    );
    const explainsDecision =
      requestedVerificationStatus === "Rejected" ||
      requestedVerificationStatus === "Needs Correction";
    const noticeChecks = explainsDecision ? failedChecks : [];
    let emailSent = !shouldEmailResident;
    let emailError = "";

    if (shouldEmailResident) {
      try {
        await sendAccountStatusEmail({
          to: resident.email,
          name: resident.name,
          status: requestedVerificationStatus || requestedAccountStatus,
          reason,
          failedChecks: noticeChecks,
        });
        emailSent = true;
      } catch (error) {
        emailSent = false;
        emailError =
          "The decision was saved, but the email could not be sent.";
        console.error(
          `Failed to send resident status email to ${resident.email}: ${error.message}`,
        );
      }
    }

    if (shouldEmailResident) {
      const notificationMessage =
        requestedVerificationStatus === "Verified"
          ? "Your resident account has been approved. You can now sign in to CommUnity."
          : requestedVerificationStatus === "Needs Correction"
            ? decisionNotice(
                "Your resident account needs correction before approval.",
                reason,
                noticeChecks,
              )
            : requestedVerificationStatus === "Rejected"
              ? decisionNotice(
                  "Your resident account registration was rejected.",
                  reason,
                  noticeChecks,
                )
              : requestedAccountStatus
                ? `Your resident account is now ${requestedAccountStatus}.`
                : `Your resident verification status is now ${nextVerificationStatus}.`;

      await pool.execute(
        `INSERT INTO notifications (user_id, user_role, title, message)
         VALUES (?, 'resident', ?, ?)`,
        [resident.rawId, "Resident verification updated", notificationMessage],
      );
      emitRealtimeEvent("notifications:changed", {
        action: "created",
        userId: resident.rawId,
        userRole: "resident",
      });
    }

    await logAudit({
      user: req.user,
      action: "residents.status_update",
      entityType: "resident_accounts",
      entityId: req.params.id,
      details: {
        verificationStatus: nextVerificationStatus,
        accountStatus: nextAccountStatus,
        reason,
        failedChecks: noticeChecks,
      },
    });
    emitRealtimeEvent("residents:changed", {
      action: "status-updated",
      data: resident,
    });
    emitRealtimeEvent("dashboard:changed", {
      reason: "resident-status-updated",
    });

    return res.json({
      data: resident,
      emailSent,
      ...(emailError ? { emailError } : {}),
    });
  } catch (error) {
    return next(error);
  }
};

// Streams the resident's uploaded selfie-with-ID file to authorized staff.
export const getResidentSelfieId = async (req, res, next) => {
  try {
    const [rows] = await pool.execute(
      "SELECT barangay, selfie_id_image FROM resident_accounts WHERE id = ?",
      [req.params.id],
    );

    if (rows.length === 0) {
      return res.status(404).json({ message: "Resident not found" });
    }

    if (
      !canViewAllResidents(req.user) &&
      rows[0].barangay !== req.user?.barangay
    ) {
      return res
        .status(403)
        .json({
          message:
            "You can only view resident documents in your assigned barangay",
        });
    }

    const imagePath = rows[0].selfie_id_image;
    if (!imagePath) {
      return res
        .status(404)
        .json({ message: "Resident has no uploaded selfie with ID" });
    }

    const resolvedPath = path.isAbsolute(imagePath)
      ? imagePath
      : path.resolve(imagePath);
    if (!fs.existsSync(resolvedPath)) {
      return res
        .status(404)
        .json({
          message: "Uploaded selfie with ID file was not found on disk",
        });
    }

    return res.sendFile(resolvedPath);
  } catch (error) {
    return next(error);
  }
};
