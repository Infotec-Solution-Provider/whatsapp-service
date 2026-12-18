import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import positiveResourceId from "../utils/positive-resource-id";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { preferDefaultChannel } from "./default-channel-order";
import prismaService from "./prisma.service";

export class SectorClientsService {
  constructor(private readonly database = prismaService) {}

  async channelAccess(session: SessionData, provider: "REMOTE" | "WABA" = "REMOTE") {
    if (session.role !== "ADMIN") throw new UnauthorizedError("Acesso restrito a administradores.");
    return withDatabaseTenant(session.instance, async () => {
      const [sectors, links] = await Promise.all([
        this.database.$queryRawUnsafe<{ id: number; name: string }[]>(
          "SELECT id,name FROM sectors WHERE instance=? AND id>0 ORDER BY name,id", session.instance),
        this.database.$queryRawUnsafe<{ clientId: number; sectorId: number | null }[]>(
          "SELECT c.id AS clientId,s.id AS sectorId FROM clients c LEFT JOIN _sector_clients sc ON sc.A=c.id " +
          "LEFT JOIN sectors s ON s.id=sc.B AND s.instance=c.instance AND s.id>0 " +
          "WHERE c.instance=? AND c.type=? AND c.is_active=1 ORDER BY c.id,s.id", session.instance, provider)
      ]);
      const channels: Record<number, number[]> = {};
      for (const { clientId, sectorId } of links) {
        const ids = channels[clientId] ??= [];
        if (sectorId !== null) ids.push(sectorId);
      }
      return { sectors, channels };
    });
  }

  async updateChannelAccess(session: SessionData, rawId: unknown, body: unknown, provider: "REMOTE" | "WABA" = "REMOTE") {
    if (session.role !== "ADMIN") throw new UnauthorizedError("Acesso restrito a administradores.");
    const clientId = positiveResourceId(rawId);
    if (!body || typeof body !== "object" || !("sectorIds" in body) || !("expectedSectorIds" in body)) {
      throw new BadRequestError("Informe os setores e a seleção anterior.");
    }
    const ids = (value: unknown) => {
      if (!Array.isArray(value) || !value.every(id => typeof id === "number")) throw new BadRequestError("Seleção de setores inválida.");
      return [...new Set(value.map(positiveResourceId))].sort((a, b) => a - b);
    };
    const selected = ids(body.sectorIds);
    const expected = ids(body.expectedSectorIds);
    await withDatabaseTenant(session.instance, () => this.database.$transaction(async tx => {
      const client = await tx.$queryRawUnsafe<{ id: number }[]>(
        "SELECT id FROM clients WHERE id=? AND instance=? AND type=? AND is_active=1 FOR UPDATE", clientId, session.instance, provider);
      if (!client.length) throw new NotFoundError("Canal não encontrado nesta empresa.");
      const rows = await tx.$queryRawUnsafe<{ id: number }[]>(
        "SELECT s.id FROM sectors s JOIN _sector_clients sc ON sc.B=s.id WHERE sc.A=? AND s.instance=? AND s.id>0 ORDER BY s.id FOR UPDATE",
        clientId, session.instance);
      const current = rows.map(({ id }) => id);
      if (current.join() === selected.join()) return;
      if (current.join() !== expected.join()) throw new ConflictError("Outro administrador alterou os setores. Reabra a seleção para atualizar.");
      const added = selected.filter(id => !current.includes(id));
      if (added.length) {
        const marks = added.map(() => "?").join(",");
        const valid = await tx.$queryRawUnsafe<{ id: number }[]>(
          `SELECT id FROM sectors WHERE instance=? AND id IN (${marks}) ORDER BY id FOR UPDATE`, session.instance, ...added);
        if (valid.length !== added.length) throw new BadRequestError("Um dos setores não pertence a esta empresa.");
        await tx.$executeRawUnsafe(`INSERT INTO _sector_clients (A,B) VALUES ${added.map(() => "(?,?)").join(",")}`,
          ...added.flatMap(id => [clientId, id]));
      }
      const removed = current.filter(id => !selected.includes(id));
      if (removed.length) {
        const marks = removed.map(() => "?").join(",");
        await tx.$executeRawUnsafe(`DELETE FROM _sector_clients WHERE A=? AND B IN (${marks})`, clientId, ...removed);
        await tx.$executeRawUnsafe(`UPDATE sectors SET default_client_id=NULL WHERE instance=? AND default_client_id=? AND id IN (${marks})`,
          session.instance, clientId, ...removed);
      }
    }));
    return { clientId, sectorIds: selected };
  }

  async list(session: SessionData, rawId: unknown) {
    const sectorId = rawId === "0" || rawId === 0 ? 0 : positiveResourceId(rawId);
    if (session.role !== "ADMIN" && sectorId !== session.sectorId) throw new UnauthorizedError("Você só pode consultar os canais do seu setor.");
    if (sectorId === 0) return [];
    const sector = await this.database.wppSector.findFirst({
      where: { id: sectorId, instance: session.instance },
      select: {
        defaultClientId: true,
        clients: { where: { instance: session.instance }, select: { id: true, name: true, type: true } }
      }
    });
    if (!sector) throw new NotFoundError("Setor não encontrado nesta empresa.");
    return preferDefaultChannel(sector.clients, sector.defaultClientId);
  }
}

export default new SectorClientsService();
