
import 'dotenv/config';
import { PrismaClient, RoleState } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';

// Env opsional:
//   SEED_STUDENT_PASSWORD  password awal (default: password123)
//   SEED_TEACHER_USERNAME akun guru yang dijadikan wali kelas PMM

type ClassData = {
  title: string;
  students: { nim: string; fullName: string }[];
};

type Material = {
  topic: string;
  description: string;
  content: string;
  test: {
    title: string;
    question: string;
    expOutput: string;
    hints: string[];
  };
};

const OLD_CLASSES = ['PMM', 'Kelas 3A', 'Kelas 3B', 'Kelas 3C'];

const prisma = new PrismaClient();

async function main() {
  // Read seed data
  const classes: ClassData[] = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'mahasiswa.json'), 'utf-8'),
  );

  const materials: Material[] = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'pmm.json'), 'utf-8'),
  );

  const password = process.env.SEED_STUDENT_PASSWORD || 'itsmultimedia1226';
  const teacherUsername = process.env.SEED_TEACHER_USERNAME;

  // Hash once, outside database transactions
  const passwordHash = await bcrypt.hash(password, 10);

  console.log('Starting PMM mahasiswa seeding...');

  // Process each class in its own transaction
  for (const item of classes) {
    console.log(`\nProcessing ${item.title}...`);

    await prisma.$transaction(
      async (tx) => {
        // 1. Get or create student role
        const role =
          (await tx.role.findFirst({
            where: { description: 'Siswa' },
          })) ??
          (await tx.role.create({
            data: { description: 'Siswa' },
          }));

        // 2. Find optional teacher
        let teacher: { id: string; fullName: string } | null = null;

        if (teacherUsername) {
          teacher = await tx.user.findFirst({
            where: {
              uCredentials: teacherUsername,
              role: { description: 'Guru' },
            },
          });

          if (!teacher) {
            throw new Error(
              `Guru "${teacherUsername}" tidak ditemukan`,
            );
          }
        }

        // 3. Helper for class assignments
        const assign = async (
          idUser: string,
          idClass: string,
          state: RoleState,
        ) => {
          const exists = await tx.classAssign.findFirst({
            where: { idUser, idClass, state },
          });

          if (!exists) {
            await tx.classAssign.create({
              data: { idUser, idClass, state },
            });
          }
        };

        // 4. Find old classes
        const oldClasses = await tx.class.findMany({
          where: {
            title: { in: OLD_CLASSES },
          },
        });

        // 5. Get or create target class
        const kelas =
          (await tx.class.findFirst({
            where: { title: item.title },
          })) ??
          (await tx.class.create({
            data: {
              title: item.title,
              waliKelas: '-',
              countTotal: 0,
            },
          }));

        // 6. Assign teacher
        if (teacher) {
          await assign(
            teacher.id,
            kelas.id,
            RoleState.GURU,
          );

          await tx.class.update({
            where: { id: kelas.id },
            data: { waliKelas: teacher.fullName },
          });
        }

        // 7. Create topics, tests, and hints
        const topicIds: string[] = [];

        for (const m of materials) {
          const topic =
            (await tx.topic.findFirst({
              where: {
                idClass: kelas.id,
                title: m.topic,
              },
            })) ??
            (await tx.topic.create({
              data: {
                idClass: kelas.id,
                title: m.topic,
                subject: m.content,
                description: m.description,
                isActive: true,
              },
            }));

          topicIds.push(topic.id);

          const { hints, ...testData } = m.test;

          const test =
            (await tx.test.findFirst({
              where: {
                idTopic: topic.id,
                title: testData.title,
              },
            })) ??
            (await tx.test.create({
              data: {
                ...testData,
                idTopic: topic.id,
                maxTries: 3,
              },
            }));

          const existingHint = await tx.hint.findFirst({
            where: { idTest: test.id },
          });

          if (!existingHint) {
            const [hint1, hint2, hint3] = hints;

            await tx.hint.create({
              data: {
                idTest: test.id,
                hint1,
                hint2,
                hint3,
              },
            });
          }
        }

        // 8. Cache test counts once per topic
        const topicMaxCounts = new Map<string, number>();

        for (const idTopic of topicIds) {
          const maxCount = await tx.test.count({
            where: { idTopic },
          });

          topicMaxCounts.set(idTopic, maxCount);
        }

        // 9. Process students
        let created = 0;

        for (const student of item.students) {
          let user = await tx.user.findFirst({
            where: {
              uCredentials: student.nim,
            },
          });

          if (!user) {
            user = await tx.user.create({
              data: {
                fullName: student.fullName,
                uCredentials: student.nim,
                uPassword: passwordHash,
                idRole: role.id,
              },
            });

            created++;
          }

          // Remove assignments from old classes
          for (const old of oldClasses) {
            await tx.classAssign.deleteMany({
              where: {
                idUser: user.id,
                idClass: old.id,
                state: RoleState.SISWA,
              },
            });
          }

          // Assign student to target class
          await assign(
            user.id,
            kelas.id,
            RoleState.SISWA,
          );

          // 10. Get existing progress in one query
          const existingProgress = await tx.progress.findMany({
            where: {
              idUser: user.id,
              idTopic: {
                in: topicIds,
              },
            },
            select: {
              idTopic: true,
            },
          });

          const existingTopicIds = new Set(
            existingProgress.map((p) => p.idTopic),
          );

          // 11. Prepare missing progress records
          const missingProgress = topicIds
            .filter(
              (idTopic) => !existingTopicIds.has(idTopic),
            )
            .map((idTopic) => ({
              idUser: user.id,
              idTopic,
              maxCount: topicMaxCounts.get(idTopic) ?? 0,
              progressCount: 0,
            }));

          // 12. Insert progress in bulk
          if (missingProgress.length > 0) {
            await tx.progress.createMany({
              data: missingProgress,
            });
          }
        }

        // 13. Update total student count
        const countTotal = await tx.classAssign.count({
          where: {
            idClass: kelas.id,
            state: RoleState.SISWA,
          },
        });

        await tx.class.update({
          where: { id: kelas.id },
          data: { countTotal },
        });

        console.log(
          `${item.title}: ${countTotal} mahasiswa ` +
          `(${created} akun baru), ${materials.length} materi`,
        );
      },
      {
        maxWait: 10000,
        timeout: 120000,
      },
    );
  }

  // 14. Update old class counts after all classes are processed
  await prisma.$transaction(
    async (tx) => {
      const oldClasses = await tx.class.findMany({
        where: {
          title: { in: OLD_CLASSES },
        },
      });

      for (const old of oldClasses) {
        const countTotal = await tx.classAssign.count({
          where: {
            idClass: old.id,
            state: RoleState.SISWA,
          },
        });

        await tx.class.update({
          where: { id: old.id },
          data: { countTotal },
        });
      }
    },
    {
      maxWait: 10000,
      timeout: 30000,
    },
  );

  console.log('\nPMM mahasiswa seeding completed successfully!');
}

main()
  .catch((error) => {
    console.error('\nSeeding gagal:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
