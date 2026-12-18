import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 Iniciando carga de datos semilla (seed)...');

  const rolAdmin = await prisma.role.upsert({
    where: { nombre: 'ADMINISTRADOR' },
    update: {},
    create: {
      nombre: 'ADMINISTRADOR',
      descripcion: 'Control total administrativo, gestión de usuarios e índice vectorial',
    },
  });

  const rolSubadmin = await prisma.role.upsert({
    where: { nombre: 'SUBADMINISTRADOR' },
    update: {},
    create: {
      nombre: 'SUBADMINISTRADOR',
      descripcion: 'Gestión de registros documentales y consulta de métricas',
    },
  });

  console.log('✅ Roles asegurados:', rolAdmin.nombre, rolSubadmin.nombre);

  const ADMIN_DEFAULT_ID = 'c56a4180-65aa-42ec-a945-5fd21dec0538';
  const adminEmail = 'admin@correo.uts.edu.co';
  const adminPasswordHash = await bcrypt.hash('Admin123*', 12);
  const adminUser = await prisma.usuario.upsert({
    where: { email: adminEmail },
    update: { passwordHash: adminPasswordHash },
    create: {
      id: ADMIN_DEFAULT_ID,
      rolId: rolAdmin.id,
      nombreCompleto: 'Administrador General UTS',
      email: adminEmail,
      passwordHash: adminPasswordHash, // bcrypt con factor de coste 12
      estadoActivo: true,
    },
  });

  console.log('✅ Usuario Administrador inicial:', adminUser.email);

  const carpetaRaiz = await prisma.carpeta.upsert({
    where: { dropboxId: 'id:UzVRN1oRKbMAAAAAAAAABw' },
    update: {},
    create: {
      dropboxId: 'id:UzVRN1oRKbMAAAAAAAAABw',
      nombre: 'BASE_DOCUMENTAL',
      rutaCompleta: '/BASE_DOCUMENTAL',
    },
  });

  console.log('✅ Carpeta raíz asegurada:', carpetaRaiz.nombre);

  console.log('✨ Seed completado exitosamente.');
}

main()
  .catch((e) => {
    console.error('❌ Error ejecutando seed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

