import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { BedStatus, Prisma, PropertyGender, SharingType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../lib/httpError";
import { asyncHandler } from "../../utils/asyncHandler";
import { validateBody } from "../../middleware/validate";
import { startOfTodayIST } from "../../utils/dates";
import { pushToOwnerTeam } from "../../lib/push";

// Everything here is open to anyone, no login: this is what a tenant sees when looking for a room.
// Only PGs the owner has switched on (isListed) are shown, and never any tenant or billing data.

// Stops people from flooding an owner with fake enquiries: 5 per hour per IP.
const enquiryLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: "Too many enquiries from this connection. Please try again later." } },
});

const searchSchema = z.object({
  city: z.string().trim().min(1).optional(),
  locality: z.string().trim().min(1).optional(),
  pincode: z.string().trim().min(3).max(10).optional(),
  sharingType: z.nativeEnum(SharingType).optional(),
  gender: z.enum(["MALE", "FEMALE"]).optional(),
  ac: z.enum(["true", "false"]).optional(),
  minRent: z.coerce.number().nonnegative().optional(),
  maxRent: z.coerce.number().nonnegative().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const enquirySchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().regex(/^[0-9+\-\s]{7,15}$/, "Enter a valid phone number"),
  email: z.string().trim().email().optional(),
  message: z.string().trim().max(500).optional(),
});

// A PG is visible when it is listed and active, its business is active, and the owner's plan is not
// ended (a PG whose owner has stopped paying drops out of the search).
function visiblePropertyWhere(): Prisma.PropertyWhereInput {
  const today = startOfTodayIST();
  return {
    isListed: true,
    isActive: true,
    organization: {
      isActive: true,
      subscription: { is: { OR: [{ trialEndsOn: { gte: today } }, { paidUntil: { gte: today } }] } },
    },
  };
}

const bedWhere = (rentMin?: number, rentMax?: number): Prisma.BedWhereInput => ({
  status: BedStatus.AVAILABLE,
  ...(rentMin !== undefined || rentMax !== undefined
    ? { monthlyRent: { ...(rentMin !== undefined ? { gte: rentMin } : {}), ...(rentMax !== undefined ? { lte: rentMax } : {}) } }
    : {}),
});

export const publicRouter = Router();

// GET /api/public/pgs?city=Jammu&locality=Gandhi&pincode=180001&sharingType=DOUBLE&gender=MALE
//     &ac=true&minRent=3000&maxRent=8000&page=1&limit=20
// Lists PGs that have at least one free bed matching the filters.
publicRouter.get(
  "/pgs",
  asyncHandler(async (req, res) => {
    const parsed = searchSchema.safeParse(req.query);
    if (!parsed.success) throw HttpError.badRequest("Invalid search", parsed.error.flatten().fieldErrors);
    const q = parsed.data;
    if (q.minRent !== undefined && q.maxRent !== undefined && q.minRent > q.maxRent) {
      throw HttpError.badRequest("minRent cannot be more than maxRent");
    }

    const roomFilter: Prisma.RoomWhereInput = {
      ...(q.sharingType ? { sharingType: q.sharingType } : {}),
      ...(q.ac ? { hasAC: q.ac === "true" } : {}),
      beds: { some: bedWhere(q.minRent, q.maxRent) },
    };

    const where: Prisma.PropertyWhereInput = {
      ...visiblePropertyWhere(),
      ...(q.city ? { city: { contains: q.city, mode: "insensitive" } } : {}),
      ...(q.locality ? { locality: { contains: q.locality, mode: "insensitive" } } : {}),
      ...(q.pincode ? { pincode: { startsWith: q.pincode } } : {}),
      // "MALE" finds PGs for men: boys-only PGs and mixed ones, not girls-only.
      ...(q.gender ? { genderPolicy: { in: [PropertyGender.ANY, q.gender === "MALE" ? PropertyGender.MALE_ONLY : PropertyGender.FEMALE_ONLY] } } : {}),
      rooms: { some: roomFilter },
    };

    const [total, properties] = await Promise.all([
      prisma.property.count({ where }),
      prisma.property.findMany({
        where,
        orderBy: [{ createdAt: "desc" }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: {
          id: true, name: true, city: true, state: true, locality: true, pincode: true,
          genderPolicy: true, amenities: true,
          rooms: {
            where: roomFilter,
            select: {
              sharingType: true, hasAC: true,
              beds: { where: bedWhere(q.minRent, q.maxRent), select: { monthlyRent: true } },
            },
          },
        },
      }),
    ]);

    const results = properties.map((p) => {
      const beds = p.rooms.flatMap((r) => r.beds.map((b) => Number(b.monthlyRent)));
      return {
        id: p.id, name: p.name, city: p.city, state: p.state, locality: p.locality, pincode: p.pincode,
        genderPolicy: p.genderPolicy, amenities: p.amenities,
        availableBeds: beds.length,
        rentFrom: Math.min(...beds),
        rentTo: Math.max(...beds),
        sharingTypes: [...new Set(p.rooms.map((r) => r.sharingType))],
        hasAC: p.rooms.some((r) => r.hasAC),
      };
    });

    res.json({ page: q.page, limit: q.limit, total, results });
  })
);

// GET /api/public/pgs/:id  -> one PG with its free beds, grouped by room
publicRouter.get(
  "/pgs/:id",
  asyncHandler(async (req, res) => {
    const property = await prisma.property.findFirst({
      where: { id: req.params.id, ...visiblePropertyWhere() },
      select: {
        id: true, name: true, addressLine: true, city: true, state: true, locality: true, pincode: true,
        description: true, genderPolicy: true, amenities: true, contactPhone: true,
        rooms: {
          where: { beds: { some: { status: BedStatus.AVAILABLE } } },
          orderBy: { roomNumber: "asc" },
          select: {
            id: true, floor: true, sharingType: true, hasAC: true, hasAttachedBath: true,
            beds: {
              where: { status: BedStatus.AVAILABLE },
              orderBy: { label: "asc" },
              select: { id: true, label: true, monthlyRent: true, securityDeposit: true },
            },
          },
        },
      },
    });
    // Hidden, unlisted and unknown PGs all look the same from outside.
    if (!property) throw HttpError.notFound("PG not found");
    res.json({ property });
  })
);

// POST /api/public/pgs/:id/enquiries  { "name": "...", "phone": "...", "message": "..." }
// A tenant leaves their details; the owner sees it under GET /api/enquiries.
publicRouter.post(
  "/pgs/:id/enquiries",
  enquiryLimiter,
  validateBody(enquirySchema),
  asyncHandler(async (req, res) => {
    const property = await prisma.property.findFirst({
      where: { id: req.params.id, ...visiblePropertyWhere() },
      select: { id: true, organizationId: true, name: true },
    });
    if (!property) throw HttpError.notFound("PG not found");

    await prisma.enquiry.create({
      data: { ...req.body, propertyId: property.id, organizationId: property.organizationId },
    });
    pushToOwnerTeam(property.organizationId, {
      title: "New enquiry",
      body: `${req.body.name} asked about ${property.name}`,
      data: { type: "ENQUIRY" },
    });
    res.status(201).json({ message: "Thanks! The owner will contact you soon." });
  })
);
