import { PrismaClient } from '@prisma/client'

/** Yandex Fleet-owned exact repair for accounts without an admitted session. */
export async function disableAccountsWithoutStorageStateV1() {
    const prisma = new PrismaClient()
    try {
        return await prisma.account.updateMany({
            where: { OR: [{ storageStateEncrypted: null }, { storageStateVerifiedAt: null }, { verifiedParkIds: null }] },
            data: { state: 'DISABLED' },
        })
    } finally {
        await prisma.$disconnect()
    }
}
