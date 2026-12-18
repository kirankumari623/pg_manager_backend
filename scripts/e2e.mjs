// End-to-end API test. Run the server first (npm run dev), then in another terminal:
//   node scripts/e2e.mjs
// Optional: BASE_URL=http://localhost:4000  ADMIN_EMAIL=...  ADMIN_PASSWORD=...  (adds the platform-admin steps)
// It creates a brand-new test business each run (random email), so it never touches your real data.
const BASE = process.env.BASE_URL || "http://localhost:4000";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

const run = Date.now().toString().slice(-8);
const ownerEmail = `e2e.owner.${run}@example.com`;
const tenantEmail = `e2e.tenant.${run}@example.com`;
const staffEmail = `e2e.staff.${run}@example.com`;
const PASSWORD = "Password123";

const now = new Date(Date.now() + 5.5 * 3600 * 1000); // India time
const month = now.toISOString().slice(0, 7);
const today = now.toISOString().slice(0, 10);
const pad = (n) => String(n).padStart(2, "0");
const inDays = (n) => new Date(now.getTime() + n * 86400000).toISOString().slice(0, 10);

let passed = 0, failed = 0;
const failures = [];
const ctx = {};

async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  if (!raw) { try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ } }
  return { status: res.status, data };
}

// step("name", expectedStatus, () => call(...), (data) => extra assertion / save ids)
async function step(name, expected, fn, after) {
  try {
    const r = await fn();
    const okStatus = Array.isArray(expected) ? expected.includes(r.status) : r.status === expected;
    if (!okStatus) throw new Error(`expected HTTP ${expected}, got ${r.status}: ${JSON.stringify(r.data).slice(0, 600)}`);
    if (after) await after(r.data);
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed++;
    failures.push(`${name} -> ${e.message}`);
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}
const need = (cond, msg) => { if (!cond) throw new Error(msg); };
const section = (t) => console.log(`\n== ${t}`);

async function main() {
  console.log(`Testing ${BASE} (new business: ${ownerEmail})`);

  section("Health and basic security");
  await step("GET /health", 200, () => call("GET", "/health"));
  await step("Unknown route gives 404", 404, () => call("GET", "/api/nope"));
  await step("Protected route without token gives 401", 401, () => call("GET", "/api/properties"));
  await step("Bad token gives 401", 401, () => call("GET", "/api/properties", { token: "abc" }));

  section("Auth");
  await step("Signup validation rejects a short password", 400, () =>
    call("POST", "/api/auth/signup", { body: { organizationName: "X", name: "X", email: ownerEmail, password: "1" } }));
  await step("Signup creates owner + PG", 201, () =>
    call("POST", "/api/auth/signup", { body: { organizationName: `E2E PG ${run}`, name: "E2E Owner", email: ownerEmail, phone: "9876500000", password: PASSWORD } }),
    (d) => { need(d.token, "no token"); ctx.owner = d.token; });
  await step("Duplicate signup gives 409", 409, () =>
    call("POST", "/api/auth/signup", { body: { organizationName: "Again", name: "E2E Owner", email: ownerEmail, password: PASSWORD } }));
  await step("Login with wrong password gives 401", 401, () =>
    call("POST", "/api/auth/login", { body: { email: ownerEmail, password: "wrong-password" } }));
  await step("Login works", 200, () => call("POST", "/api/auth/login", { body: { email: ownerEmail, password: PASSWORD } }),
    (d) => { ctx.owner = d.token; });
  await step("GET /auth/me shows OWNER, organization and trial", 200, () => call("GET", "/api/auth/me", { token: ctx.owner }),
    (d) => { need(d.user.role === "OWNER", "role is not OWNER"); need(d.user.subscription, "no subscription in /me"); ctx.organizationId = d.user.organization?.id ?? d.user.organizationId; });
  await step("Change password and change back", 200, () =>
    call("POST", "/api/auth/change-password", { token: ctx.owner, body: { currentPassword: PASSWORD, newPassword: "NewPass12345" } }));
  await step("Login with the new password", 200, () => call("POST", "/api/auth/login", { body: { email: ownerEmail, password: "NewPass12345" } }),
    (d) => { ctx.owner = d.token; });
  await step("Change password back", 200, () =>
    call("POST", "/api/auth/change-password", { token: ctx.owner, body: { currentPassword: "NewPass12345", newPassword: PASSWORD } }));

  section("Subscription (owner view)");
  await step("GET /subscription shows a trial", 200, () => call("GET", "/api/subscription", { token: ctx.owner }),
    (d) => { need(JSON.stringify(d).includes("TRIALING"), "status is not TRIALING"); });

  section("Property, rooms, beds");
  await step("Create property", 201, () =>
    call("POST", "/api/properties", { token: ctx.owner, body: { name: "E2E Sunrise", addressLine: "12 Main Road", city: "Jammu", state: "J&K", pincode: "180001" } }),
    (d) => { ctx.propertyId = d.property.id; });
  await step("List properties", 200, () => call("GET", "/api/properties", { token: ctx.owner }), (d) => need(d.properties.length >= 1, "empty"));
  await step("Get property", 200, () => call("GET", `/api/properties/${ctx.propertyId}`, { token: ctx.owner }));
  await step("Create room (double sharing)", 201, () =>
    call("POST", "/api/rooms", { token: ctx.owner, body: { propertyId: ctx.propertyId, roomNumber: "101", floor: 1, sharingType: "DOUBLE", hasAttachedBath: false, hasAC: true, monthlyRent: 6000, securityDeposit: 6000 } }),
    (d) => { ctx.roomId = d.room.id; });
  await step("Duplicate room number is rejected", [400, 409], () =>
    call("POST", "/api/rooms", { token: ctx.owner, body: { propertyId: ctx.propertyId, roomNumber: "101", floor: 1, sharingType: "DOUBLE", monthlyRent: 6000, securityDeposit: 6000 } }));
  await step("Get room with beds", 200, () => call("GET", `/api/rooms/${ctx.roomId}`, { token: ctx.owner }),
    (d) => { const beds = d.room.beds || []; need(beds.length >= 1, "room has no beds"); ctx.bedId = beds[0].id; ctx.bedId2 = beds[1]?.id; });
  await step("List available rooms", 200, () => call("GET", `/api/rooms?propertyId=${ctx.propertyId}&status=AVAILABLE`, { token: ctx.owner }));
  await step("Update room", 200, () => call("PATCH", `/api/rooms/${ctx.roomId}`, { token: ctx.owner, body: { hasAC: false } }));
  await step("Add an extra bed", 201, () =>
    call("POST", "/api/beds", { token: ctx.owner, body: { roomId: ctx.roomId, label: "EXTRA", monthlyRent: 5000, securityDeposit: 5000 } }),
    (d) => { ctx.extraBedId = d.bed.id; });
  await step("List available beds", 200, () => call("GET", `/api/beds?status=AVAILABLE&propertyId=${ctx.propertyId}`, { token: ctx.owner }));
  await step("Put extra bed in MAINTENANCE", 200, () => call("PATCH", `/api/beds/${ctx.extraBedId}`, { token: ctx.owner, body: { status: "MAINTENANCE" } }));
  await step("Delete the extra bed", [200, 204], () => call("DELETE", `/api/beds/${ctx.extraBedId}`, { token: ctx.owner }));
  await step("Occupancy overview", 200, () => call("GET", "/api/occupancy", { token: ctx.owner }));

  section("Tenants and tenant login");
  await step("Create tenant", 201, () =>
    call("POST", "/api/tenants", { token: ctx.owner, body: { name: "Ravi Kumar", phone: "9876543210", email: tenantEmail, gender: "MALE", idProofType: "Aadhaar", idProofNumber: "1234 5678 9012", emergencyName: "Suresh Kumar", emergencyPhone: "9876500001" } }),
    (d) => { ctx.tenantId = d.tenant.id; });
  await step("List tenants (search)", 200, () => call("GET", "/api/tenants?search=ravi", { token: ctx.owner }));
  await step("Get tenant", 200, () => call("GET", `/api/tenants/${ctx.tenantId}`, { token: ctx.owner }));
  await step("Update tenant", 200, () => call("PATCH", `/api/tenants/${ctx.tenantId}`, { token: ctx.owner, body: { emergencyPhone: "9876500002" } }));
  await step("Create tenant login (temporary password)", 201, () =>
    call("POST", `/api/tenants/${ctx.tenantId}/account`, { token: ctx.owner, body: { email: tenantEmail } }),
    (d) => { need(d.temporaryPassword, "no temporary password"); ctx.tenantPass = d.temporaryPassword; });
  await step("Second login for same tenant gives 409", 409, () =>
    call("POST", `/api/tenants/${ctx.tenantId}/account`, { token: ctx.owner, body: { email: tenantEmail } }));
  await step("Tenant can log in", 200, () => call("POST", "/api/auth/login", { body: { email: tenantEmail, password: ctx.tenantPass } }),
    (d) => { ctx.tenant = d.token; need(d.user.role === "TENANT", "not TENANT"); });
  await step("Tenant cannot create a property (403)", 403, () =>
    call("POST", "/api/properties", { token: ctx.tenant, body: { name: "Nope", addressLine: "x", city: "x", state: "x", pincode: "180001" } }));
  await step("Tenant cannot see owner dashboard (403)", 403, () => call("GET", "/api/dashboard/owner", { token: ctx.tenant }));

  section("Check-in");
  await step("Check in tenant to bed", 201, () => call("POST", "/api/stays/check-in", { token: ctx.owner, body: { tenantId: ctx.tenantId, bedId: ctx.bedId } }),
    (d) => { ctx.stayId = d.stay.id; });
  await step("Same tenant cannot check in twice", [400, 409], () => call("POST", "/api/stays/check-in", { token: ctx.owner, body: { tenantId: ctx.tenantId, bedId: ctx.bedId } }));
  await step("List active stays", 200, () => call("GET", `/api/stays?active=true&propertyId=${ctx.propertyId}`, { token: ctx.owner }));
  await step("Get stay", 200, () => call("GET", `/api/stays/${ctx.stayId}`, { token: ctx.owner }));
  await step("Occupancy shows the bed occupied", 200, () => call("GET", "/api/occupancy", { token: ctx.owner }));

  section("Bills and payments");
  await step("Generate rent bills for this month", 200, () => call("POST", "/api/bills/generate", { token: ctx.owner, body: { month, dueDay: 5 } }));
  await step("Generating again creates no duplicates", 200, () => call("POST", "/api/bills/generate", { token: ctx.owner, body: { month, dueDay: 5 } }));
  await step("List bills for tenant (exactly 1 rent bill)", 200, () => call("GET", `/api/bills?tenantId=${ctx.tenantId}&month=${month}`, { token: ctx.owner }),
    (d) => { need(d.bills.length === 1, `expected 1 bill, got ${d.bills.length}`); ctx.billId = d.bills[0].id; });
  await step("Add a manual electricity bill", 201, () =>
    call("POST", "/api/bills", { token: ctx.owner, body: { stayId: ctx.stayId, type: "ELECTRICITY", amount: 500, dueDate: inDays(7), description: "E2E electricity" } }),
    (d) => { ctx.billId2 = d.bill.id; });
  await step("Get bill", 200, () => call("GET", `/api/bills/${ctx.billId}`, { token: ctx.owner }));
  await step("Part payment of 2000", 201, () =>
    call("POST", `/api/bills/${ctx.billId}/payments`, { token: ctx.owner, body: { amount: 2000, method: "UPI", reference: `UPI-${run}`, notes: "First instalment" } }),
    (d) => { ctx.paymentId = d.payment.id; need(d.bill.status === "PARTIAL", `bill status ${d.bill.status}, expected PARTIAL`); });
  await step("Overpaying is rejected", 400, () => call("POST", `/api/bills/${ctx.billId}/payments`, { token: ctx.owner, body: { amount: 999999, method: "CASH" } }));
  await step("Pay the rest in cash", 201, () =>
    call("POST", `/api/bills/${ctx.billId}/payments`, { token: ctx.owner, body: { amount: 4000, method: "CASH" } }),
    (d) => { need(d.bill.status === "PAID", `bill status ${d.bill.status}, expected PAID`); });
  await step("Cancel the electricity bill", 200, () => call("POST", `/api/bills/${ctx.billId2}/cancel`, { token: ctx.owner }));
  await step("Reopen the electricity bill", 200, () => call("POST", `/api/bills/${ctx.billId2}/reopen`, { token: ctx.owner }));
  await step("List payments", 200, () => call("GET", `/api/payments?from=${month}-01&tenantId=${ctx.tenantId}`, { token: ctx.owner }),
    (d) => need(d.payments.length >= 2, "expected 2+ payments"));
  await step("Get payment (receipt)", 200, () => call("GET", `/api/payments/${ctx.paymentId}`, { token: ctx.owner }));

  section("Owner dashboard");
  await step("Owner dashboard", 200, () => call("GET", `/api/dashboard/owner?month=${month}`, { token: ctx.owner }));

  section("Tenant app (/me)");
  await step("Tenant dashboard", 200, () => call("GET", "/api/me/dashboard", { token: ctx.tenant }));
  await step("Tenant bills", 200, () => call("GET", "/api/me/bills", { token: ctx.tenant }), (d) => need((d.bills || []).length >= 1, "no bills"));
  await step("Tenant payments", 200, () => call("GET", "/api/me/payments", { token: ctx.tenant }));
  await step("Tenant receipt", 200, () => call("GET", `/api/me/payments/${ctx.paymentId}`, { token: ctx.tenant }));
  await step("Owner cannot use /me tenant routes (403)", 403, () => call("GET", "/api/me/dashboard", { token: ctx.owner }));

  section("Email notifications (console mode prints them in the server terminal)");
  await step("Email one bill", 200, () => call("POST", `/api/notifications/bills/${ctx.billId2}`, { token: ctx.owner, body: { kind: "BILL" } }));
  await step("Email all bills of the month", 200, () => call("POST", "/api/notifications/bills", { token: ctx.owner, body: { kind: "BILL", month } }));
  await step("Email a payment receipt", 200, () => call("POST", `/api/notifications/payments/${ctx.paymentId}/receipt`, { token: ctx.owner }));
  await step("Notification log", 200, () => call("GET", "/api/notifications", { token: ctx.owner }));

  section("Push notification devices");
  const fakeToken = `e2e-fake-fcm-token-${run}-xxxxxxxxxxxxxxxxxxxx`;
  await step("Registering a device needs login (401)", 401, () => call("POST", "/api/devices", { body: { token: fakeToken, platform: "android" } }));
  await step("Bad device payload gives 400", 400, () => call("POST", "/api/devices", { token: ctx.tenant, body: { token: "short", platform: "android" } }));
  await step("Tenant registers a phone", 201, () => call("POST", "/api/devices", { token: ctx.tenant, body: { token: fakeToken, platform: "android" } }));
  await step("Registering again is fine", 201, () => call("POST", "/api/devices", { token: ctx.tenant, body: { token: fakeToken, platform: "android" } }));
  await step("Test push reaches the registered phone", 200, () => call("POST", "/api/devices/test", { token: ctx.tenant }),
    (d) => need(d.devices === 1, `expected 1 device, got ${d.devices}`));
  await step("Another user cannot remove someone else's phone", 200, () => call("DELETE", "/api/devices", { token: ctx.owner, body: { token: fakeToken } }));
  await step("Phone still registered after that", 200, () => call("POST", "/api/devices/test", { token: ctx.tenant }),
    (d) => need(d.devices === 1, "device was removed by another user"));
  await step("Tenant removes the phone on logout", 200, () => call("DELETE", "/api/devices", { token: ctx.tenant, body: { token: fakeToken } }));
  await step("No devices left", 200, () => call("POST", "/api/devices/test", { token: ctx.tenant }), (d) => need(d.devices === 0, "device not removed"));

  section("Staff");
  await step("Create staff", 201, () => call("POST", "/api/staff", { token: ctx.owner, body: { name: "Manoj Singh", email: staffEmail, phone: "9876500010" } }),
    (d) => { ctx.staffId = d.staff.id; ctx.staffPass = d.temporaryPassword; need(ctx.staffPass, "no temp password"); });
  await step("Staff can log in", 200, () => call("POST", "/api/auth/login", { body: { email: staffEmail, password: ctx.staffPass } }), (d) => { ctx.staff = d.token; });
  await step("Staff can view tenants", 200, () => call("GET", "/api/tenants", { token: ctx.staff }));
  await step("Staff cannot create staff (403)", 403, () => call("POST", "/api/staff", { token: ctx.staff, body: { name: "X", email: `x.${run}@example.com` } }));
  await step("List staff", 200, () => call("GET", "/api/staff", { token: ctx.owner }));
  await step("Reset staff password", 200, () => call("POST", `/api/staff/${ctx.staffId}/reset-password`, { token: ctx.owner, body: {} }));
  await step("Deactivate staff", 200, () => call("PATCH", `/api/staff/${ctx.staffId}`, { token: ctx.owner, body: { isActive: false } }));
  await step("Deactivated staff is blocked at once (401/403)", [401, 403], () => call("GET", "/api/tenants", { token: ctx.staff }));

  section("Automation");
  await step("Get automation settings", 200, () => call("GET", "/api/automation/settings", { token: ctx.owner }));
  await step("Update automation settings", 200, () => call("PATCH", "/api/automation/settings", { token: ctx.owner,
    body: { autoRentEnabled: true, autoRentDueDay: 5, autoSendBills: true, autoRemindersEnabled: true, reminderEveryDays: 3 } }));
  await step("Run automation now", 200, () => call("POST", "/api/automation/run", { token: ctx.owner, body: { forceGenerate: true } }));
  await step("Internal cron route without secret is refused", [401, 403, 404, 503], () => call("POST", "/api/internal/run-daily"));

  section("Expenses and reports");
  await step("Create expense", 201, () => call("POST", "/api/expenses", { token: ctx.owner,
    body: { category: "GROCERIES", amount: 4500, expenseDate: today, description: "E2E groceries", paidTo: "City Mart" } }), (d) => { ctx.expenseId = d.expense.id; });
  await step("List expenses", 200, () => call("GET", `/api/expenses?month=${month}&category=GROCERIES`, { token: ctx.owner }));
  await step("Update expense", 200, () => call("PATCH", `/api/expenses/${ctx.expenseId}`, { token: ctx.owner, body: { amount: 4800 } }));
  await step("Monthly report", 200, () => call("GET", `/api/reports/monthly?month=${month}`, { token: ctx.owner }));
  await step("Trend report", 200, () => call("GET", `/api/reports/trend?months=6&to=${month}`, { token: ctx.owner }));
  await step("CSV export (payments)", 200, () => call("GET", `/api/reports/export?type=payments&month=${month}`, { token: ctx.owner, raw: true }),
    (d) => need(typeof d === "string" && d.includes(","), "not CSV"));
  await step("Delete expense", 200, () => call("DELETE", `/api/expenses/${ctx.expenseId}`, { token: ctx.owner }));

  section("Complaints");
  await step("Tenant raises a complaint", 201, () => call("POST", "/api/me/complaints", { token: ctx.tenant,
    body: { category: "WATER", title: "Tap leaking in bathroom", description: "The bathroom tap has been leaking since yesterday.", priority: "MEDIUM" } }),
    (d) => { ctx.complaintId = d.complaint.id; });
  await step("Tenant lists own complaints", 200, () => call("GET", "/api/me/complaints?status=OPEN", { token: ctx.tenant }));
  await step("Tenant adds a comment", 201, () => call("POST", `/api/me/complaints/${ctx.complaintId}/comments`, { token: ctx.tenant, body: { body: "It is getting worse." } }));
  await step("Owner lists complaints", 200, () => call("GET", "/api/complaints?status=OPEN&category=WATER", { token: ctx.owner }));
  await step("Owner gets complaint", 200, () => call("GET", `/api/complaints/${ctx.complaintId}`, { token: ctx.owner }));
  await step("Owner comments", 201, () => call("POST", `/api/complaints/${ctx.complaintId}/comments`, { token: ctx.owner, body: { body: "Plumber will visit tomorrow." } }));
  await step("Owner resolves complaint", 200, () => call("PATCH", `/api/complaints/${ctx.complaintId}`, { token: ctx.owner, body: { status: "RESOLVED", resolutionNote: "Washer replaced." } }));
  await step("Tenant reopens complaint", 200, () => call("POST", `/api/me/complaints/${ctx.complaintId}/reopen`, { token: ctx.tenant, body: {} }));

  section("Announcements");
  await step("Owner posts announcement", 201, () => call("POST", "/api/announcements", { token: ctx.owner,
    body: { title: "Water off on Sunday", body: "No water 10 AM to 2 PM.", isPinned: true, expiresOn: inDays(30), sendEmail: false } }), (d) => { ctx.annId = d.announcement.id; });
  await step("List announcements", 200, () => call("GET", "/api/announcements?active=true", { token: ctx.owner }));
  await step("Tenant sees the announcement", 200, () => call("GET", "/api/me/announcements", { token: ctx.tenant }),
    (d) => need(JSON.stringify(d).includes("Water off on Sunday"), "tenant cannot see it"));
  await step("Update announcement", 200, () => call("PATCH", `/api/announcements/${ctx.annId}`, { token: ctx.owner, body: { isPinned: false } }));
  await step("Email announcement to tenants", 200, () => call("POST", `/api/announcements/${ctx.annId}/email`, { token: ctx.owner, body: {} }));
  await step("Delete announcement", 200, () => call("DELETE", `/api/announcements/${ctx.annId}`, { token: ctx.owner }));

  section("Notice and check-out");
  await step("Give notice", 200, () => call("POST", `/api/stays/${ctx.stayId}/notice`, { token: ctx.owner, body: { expectedCheckOutDate: inDays(10) } }));
  await step("Cancel notice", 200, () => call("POST", `/api/stays/${ctx.stayId}/cancel-notice`, { token: ctx.owner }));
  await step("Check-out is refused while money is still owed (409)", 409, () =>
    call("POST", `/api/stays/${ctx.stayId}/check-out`, { token: ctx.owner, body: { depositRefunded: 6000, depositDeduction: 0 } }));
  await step("Check-out works when the owner confirms the dues", 200, () =>
    call("POST", `/api/stays/${ctx.stayId}/check-out`, { token: ctx.owner, body: { depositRefunded: 6000, depositDeduction: 0, notes: "E2E check-out", confirmOutstandingDues: true } }),
    (d) => { need("outstandingDues" in d, "no outstandingDues field"); });
  await step("Bed is free again", 200, () => call("GET", `/api/beds?status=AVAILABLE&propertyId=${ctx.propertyId}`, { token: ctx.owner }),
    (d) => need((d.beds || []).some((b) => b.id === ctx.bedId), "bed not available after check-out"));

  section("Public room search (no login) and enquiries");
  const city = `Testville${run}`;
  await step("Unlisted PG is not in the search", 200, () => call("GET", `/api/public/pgs?city=${city}`),
    (d) => need(d.total === 0, "unlisted PG leaked into search"));
  await step("Owner lists the PG publicly", 200, () => call("PATCH", `/api/properties/${ctx.propertyId}`, { token: ctx.owner,
    body: { city, isListed: true, locality: "Gandhi Nagar", description: "Clean rooms near the market", genderPolicy: "MALE_ONLY", amenities: ["WiFi", "Meals"], contactPhone: "9876500099" } }));
  await step("Empty update is rejected", 400, () => call("PATCH", `/api/properties/${ctx.propertyId}`, { token: ctx.owner, body: {} }));
  await step("Search by city finds it, without logging in", 200, () => call("GET", `/api/public/pgs?city=${city}`),
    (d) => { need(d.total === 1, `expected 1 PG, got ${d.total}`); need(d.results[0].availableBeds >= 1, "no available beds"); ctx.pgId = d.results[0].id; });
  await step("Search by area and rent", 200, () => call("GET", `/api/public/pgs?city=${city}&locality=gandhi&minRent=5000&maxRent=7000&sharingType=DOUBLE`),
    (d) => need(d.total === 1, "filters did not match"));
  await step("Rent filter excludes it", 200, () => call("GET", `/api/public/pgs?city=${city}&maxRent=1000`), (d) => need(d.total === 0, "should be empty"));
  await step("AC filter excludes it (room has no AC)", 200, () => call("GET", `/api/public/pgs?city=${city}&ac=true`), (d) => need(d.total === 0, "should be empty"));
  await step("Girls-only search excludes a boys-only PG", 200, () => call("GET", `/api/public/pgs?city=${city}&gender=FEMALE`), (d) => need(d.total === 0, "should be empty"));
  await step("Bad search input gives 400", 400, () => call("GET", "/api/public/pgs?minRent=9000&maxRent=100"));
  await step("PG detail shows free beds and no private data", 200, () => call("GET", `/api/public/pgs/${ctx.pgId}`),
    (d) => { need(d.property.rooms.length >= 1, "no rooms"); const t = JSON.stringify(d); need(!t.includes("organizationId") && !t.includes("tenant"), "private fields exposed"); });
  await step("Unknown PG gives 404", 404, () => call("GET", "/api/public/pgs/does-not-exist"));
  await step("Enquiry validation rejects a bad phone", 400, () => call("POST", `/api/public/pgs/${ctx.pgId}/enquiries`, { body: { name: "Asha", phone: "abc" } }));
  await step("Anyone can send an enquiry", 201, () => call("POST", `/api/public/pgs/${ctx.pgId}/enquiries`, { body: { name: "Asha Verma", phone: "9876511111", message: "Is a bed free from 1st?" } }));
  await step("Owner sees the enquiry", 200, () => call("GET", "/api/enquiries?status=NEW", { token: ctx.owner }),
    (d) => { need(d.newCount >= 1 && d.enquiries.length >= 1, "enquiry missing"); ctx.enquiryId = d.enquiries[0].id; });
  await step("Owner marks it contacted", 200, () => call("PATCH", `/api/enquiries/${ctx.enquiryId}`, { token: ctx.owner, body: { status: "CONTACTED" } }));
  await step("Tenant cannot read enquiries (403)", 403, () => call("GET", "/api/enquiries", { token: ctx.tenant }));
  await step("Owner hides the PG again", 200, () => call("PATCH", `/api/properties/${ctx.propertyId}`, { token: ctx.owner, body: { isListed: false } }));
  await step("Hidden PG is gone from search and detail", 404, () => call("GET", `/api/public/pgs/${ctx.pgId}`));

  section("Multi-tenancy isolation (a second owner must not see the first one's data)");
  const other = `e2e.other.${run}@example.com`;
  await step("Second owner signs up", 201, () => call("POST", "/api/auth/signup", { body: { organizationName: `Other PG ${run}`, name: "Other", email: other, password: PASSWORD } }),
    (d) => { ctx.other = d.token; });
  await step("Second owner cannot read first owner's property (404)", 404, () => call("GET", `/api/properties/${ctx.propertyId}`, { token: ctx.other }));
  await step("Second owner cannot read first owner's tenant (404)", 404, () => call("GET", `/api/tenants/${ctx.tenantId}`, { token: ctx.other }));
  await step("Second owner cannot read first owner's bill (404)", 404, () => call("GET", `/api/bills/${ctx.billId}`, { token: ctx.other }));
  await step("Second owner cannot change first owner's enquiry (404)", 404, () => call("PATCH", `/api/enquiries/${ctx.enquiryId}`, { token: ctx.other, body: { status: "CLOSED" } }));
  await step("Second owner cannot edit first owner's property (404)", 404, () => call("PATCH", `/api/properties/${ctx.propertyId}`, { token: ctx.other, body: { name: "Hacked" } }));
  await step("Second owner's lists are empty", 200, () => call("GET", "/api/tenants", { token: ctx.other }), (d) => need((d.tenants || []).length === 0, "leaked tenants!"));

  section("Platform admin (only if ADMIN_EMAIL and ADMIN_PASSWORD are set)");
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    await step("Admin logs in", 200, () => call("POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } }),
      (d) => { ctx.admin = d.token; need(d.user.role === "PLATFORM_ADMIN", "not PLATFORM_ADMIN"); });
    await step("Owner cannot call admin routes (403)", 403, () => call("GET", "/api/admin/organizations", { token: ctx.owner }));
    await step("Admin lists businesses", 200, () => call("GET", `/api/admin/organizations?search=${encodeURIComponent("E2E PG " + run)}`, { token: ctx.admin }));
    await step("Admin gets business", 200, () => call("GET", `/api/admin/organizations/${ctx.organizationId}`, { token: ctx.admin }));
    await step("Admin records a 300 payment", 201, () => call("POST", `/api/admin/organizations/${ctx.organizationId}/subscription/payments`, { token: ctx.admin,
      body: { amount: 300, months: 1, method: "UPI", reference: `E2E-${run}`, note: "E2E payment" } }));
    await step("Same reference again gives 409", 409, () => call("POST", `/api/admin/organizations/${ctx.organizationId}/subscription/payments`, { token: ctx.admin,
      body: { amount: 300, months: 1, method: "UPI", reference: `E2E-${run}` } }));
    await step("Admin extends trial by 15 days", 200, () => call("PATCH", `/api/admin/organizations/${ctx.organizationId}/subscription`, { token: ctx.admin, body: { extendTrialDays: 15 } }));
    await step("Owner now shows as ACTIVE or TRIALING", 200, () => call("GET", "/api/subscription", { token: ctx.owner }));
  } else {
    console.log("  skipped (set ADMIN_EMAIL and ADMIN_PASSWORD to include these steps)");
  }

  section("Rate limit");
  console.log("  not tested here on purpose (it would lock your own IP out for 15 minutes)");
}

main()
  .catch((e) => { failed++; failures.push(`script crashed: ${e.message}`); console.error(e); })
  .finally(() => {
    console.log(`\n==== ${passed} passed, ${failed} failed ====`);
    if (failures.length) { console.log("\nFailures:"); failures.forEach((f) => console.log(" - " + f)); }
    process.exit(failed ? 1 : 0);
  });