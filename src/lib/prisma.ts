import { PrismaClient } from "@prisma/client";

// One shared client for the whole app.
//
// Every query inside a transaction (check-in, payments, signup...) is a round trip to the database.
// With a database far away, or one that is just waking up (Neon free plan), the default limit of
// 5 seconds can run out in the middle of a check-in. These limits give it room.
export const prisma = new PrismaClient({
  transactionOptions: {
    maxWait: 10_000, // how long to wait to start a transaction
    timeout: 30_000, // how long a transaction may run
  },
});
