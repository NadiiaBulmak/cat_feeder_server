import {
  WebSocketGateway,
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketServer,
} from '@nestjs/websockets';
import { WebSocket } from 'ws';
import type { Server } from 'ws';
import type { IncomingMessage } from 'http';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { FeederState } from '../shared/enums.js';
import { EventType, type Prisma } from '@prisma/client';
import { ERROR_MESSAGES } from '../shared/error-messages.js';
import { LOG_MESSAGES } from '../shared/log-messages.js';
import { BleState } from './interfaces/bleState.js';
import { FeederStateType } from './types/feederStateType.js';

type FeederWithCats = Prisma.FeederGetPayload<{
  include: { feederCats: { include: { cat: true } } };
}>;

@WebSocketGateway({ path: '/ws/device' })
export class FeedersGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private connectedDevices = new Map<string, WebSocket>();
  private pendingDistanceRequests = new Map<
    string,
    (distance: number) => void
  >();

  private bleState = new Map<string, BleState>();
  private lastDistanceCheck = new Map<string, number>();

  private readonly logger = new Logger(FeedersGateway.name);

  constructor(
    private prisma: PrismaService,
  ) {}

  async handleConnection(client: WebSocket, request: IncomingMessage) {
    try {
      const url = new URL(request.url || '', `http://${request.headers.host}`);
      const rawDeviceId = url.searchParams.get('deviceId');

      if (!rawDeviceId) {
        client.close(1008, ERROR_MESSAGES.deviceIdRequired);
        return;
      }

      const deviceId = rawDeviceId.trim();
      this.connectedDevices.set(deviceId, client);

      const connectedFeeder = await this.prisma.feeder.findUnique({
        where: { deviceId },
        select: { id: true },
      });

      if (connectedFeeder) {
        await this.prisma.feeder.update({
          where: { id: connectedFeeder.id },
          data: { isActive: true },
        });

      }

      this.logger.log(LOG_MESSAGES.deviceConnected(deviceId));

      const feeder = await this.prisma.feeder.findUnique({
        where: { deviceId },
        select: { desiredState: true },
      });

      if (feeder) {
        client.send(JSON.stringify({ command: feeder.desiredState }));
      }

      client.on('message', async (message: Buffer) => {
        const msg = message.toString().trim();

        if (msg === 'ping') {
          client.send('pong');
          return;
        }

        if (msg.startsWith('{')) {
          try {
            const data = JSON.parse(msg);
            if (data.event === 'BLE_DETECTED' && data.mac) {
              if (data.rssi < -65) {
                return;
              }
              const cleanMac = data.mac.trim().toLowerCase();
              this.bleState.set(cleanMac, {
                lastSeen: Date.now(),
                rssi: data.rssi,
              });

              const feederCat = await this.prisma.feederCat.findFirst({
                where: {
                  cat: { bleMac: { equals: cleanMac, mode: 'insensitive' } },
                },
                include: { feeder: true },
              });

              const targetDeviceId =
                feederCat?.feeder?.deviceId || 'esp8266-feeder-01';
              const now = Date.now();
              const lastCheck = this.lastDistanceCheck.get(targetDeviceId) || 0;

              if (
                this.connectedDevices.has(targetDeviceId) &&
                feederCat?.feeder?.actualState !== FeederState.OPEN &&
                !this.pendingDistanceRequests.has(targetDeviceId) &&
                now - lastCheck >= 3000
              ) {
                this.lastDistanceCheck.set(targetDeviceId, now);

                try {
                  const currentDistance =
                    await this.requestDistance(targetDeviceId);

                  if (currentDistance > 0 && currentDistance <= 350) {
                    this.logger.log(
                      `🟢 Action: OPEN | Trigger: BLE_PROACTIVE | Distance: ${currentDistance}mm | Tag: ${cleanMac} | RSSI: ${data.rssi} dBm`,
                    );
                    this.sendCommandToDevice(
                      targetDeviceId,
                      'OPEN',
                      feederCat?.catId,
                    );
                  }
                } catch (err) {
                  this.logger.debug(
                    `⚠️ Skip check for ${targetDeviceId}: Timeout`,
                  );
                }
              }
            }

            if (data.event === 'BLE_DISCONNECTED' && data.mac) {
              const cleanMac = data.mac.trim().toLowerCase();
              this.logger.warn(`🔴 [BLE] iTag ${cleanMac} disconnected`);

              if (this.bleState.has(cleanMac)) {
                this.bleState.set(cleanMac, {
                  lastSeen: 0,
                  rssi: null,
                });
              }
            }

            if (
              data.event === 'DISTANCE_REPORT' &&
              data.distance !== undefined
            ) {
              const resolveWaitingRequest =
                this.pendingDistanceRequests.get(deviceId);
              if (resolveWaitingRequest) {
                resolveWaitingRequest(data.distance);
                this.pendingDistanceRequests.delete(deviceId);
              }
            }

            if (data.event === 'REQUEST_SYNC') {
              const currentFeeder = await this.prisma.feeder.findUnique({
                where: { deviceId },
                select: { desiredState: true },
              });

              const commandToSend =
                currentFeeder?.desiredState || FeederState.CLOSED;
              client.send(JSON.stringify({ command: commandToSend }));
            }

            if (data.event === 'STATE_CHANGED' && data.state) {
              const newState =
                data.state === 'OPEN' ? FeederState.OPEN : FeederState.CLOSED;

              const updatedFeeder = await this.prisma.feeder.update({
                where: { deviceId },
                data: {
                  actualState: newState,
                  desiredState: newState,
                  // ...(newState === FeederState.CLOSED && {
                  //   desiredState: FeederState.CLOSED,
                  // }),
                },
              });

              if (newState === FeederState.OPEN) {
                this.logger.log(LOG_MESSAGES.feederOpened(deviceId));
                await this.prisma.feedingEvent.create({
                  data: {
                    feederId: updatedFeeder.id,
                    eventType: EventType.FEEDER_OPENED,
                  },
                });
              }

              if (newState === FeederState.CLOSED) {
                this.logger.log(LOG_MESSAGES.feederClosed(deviceId));
                await this.prisma.feedingEvent.create({
                  data: {
                    feederId: updatedFeeder.id,
                    eventType: EventType.FEEDER_CLOSED,
                    metadata: { reason: 'AUTO_CLOSE_OR_COMMAND' },
                  },
                });
              }
            }

            if (data.event === 'CAT_APPROACHED') {
              const feederCat = await this.prisma.feederCat.findFirst({
                where: { feeder: { deviceId } },
                include: { cat: true, feeder: true },
              });
              console.log('FeederCat:', feederCat);

              const targetMac = feederCat?.cat?.bleMac
                ? feederCat.cat.bleMac.trim().toLowerCase()
                : 'ff:ff:55:04:dc:bd';

              const tagState = this.bleState.get(targetMac);
              const lastSeen = tagState?.lastSeen || 0;
              const currentRssi = tagState?.rssi ?? 'N/A';

              const timeDiffMs = Date.now() - lastSeen;
              const isTagNearby = timeDiffMs <= 15000;
              const isNightMode = this.isNightMode();
              const isAutoMode = feederCat?.feeder?.isAutoMode ?? false;
              console.log(
                ' feeder should be opened',
                isTagNearby || isNightMode || isAutoMode,
              );

              if (isTagNearby || isNightMode || isAutoMode) {
                this.logger.log(
                  `🟢 Action: OPEN | Trigger: LASER | AUTO MODE ${isNightMode || isAutoMode ? 'ACTIVE' : 'INACTIVE'} | Distance: ${data.distance ?? 'N/A'}mm | Tag: ${targetMac} | RSSI: ${currentRssi} dBm | LastSeen: ${(timeDiffMs / 1000).toFixed(1)}s ago`,
                );
                this.sendCommandToDevice(deviceId, 'OPEN', feederCat?.catId);
              }
            }

            if (data.event === 'CAT_LEFT') {
              this.logger.log(`🐈 [CAT_LEFT] Distance: ${data.distance} мм.`);
            }
          } catch (e) {
            this.logger.error(
              LOG_MESSAGES.jsonMessageProcessingFailed(deviceId),
              e,
            );
          }
        }
      });
    } catch (error) {
      this.logger.error(LOG_MESSAGES.deviceConnectionFailed, error);
    }
  }

  async handleDisconnect(client: WebSocket) {
    for (const [deviceId, socket] of this.connectedDevices.entries()) {
      if (socket === client) {
        this.connectedDevices.delete(deviceId);

        const connectedFeeder = await this.prisma.feeder.findUnique({
          where: { deviceId },
          select: { id: true },
        });

        if (connectedFeeder) {
          await this.prisma.feeder.update({
            where: { id: connectedFeeder.id },
            data: { isActive: false },
          });
        }

        this.logger.log(LOG_MESSAGES.deviceDisconnected(deviceId));
        break;
      }
    }
  }

  isNightMode(): boolean {
    const kyivHourString = new Date().toLocaleString('en-US', {
      timeZone: 'Europe/Kyiv',
      hour: 'numeric',
      hour12: false,
    });
    const currentHour = parseInt(kyivHourString, 10) % 24;

    return currentHour >= 23 || currentHour < 8;
  }

  async requestDistance(deviceId: string): Promise<number> {
    const isSent = this.sendCommandToDevice(deviceId, 'GET_DISTANCE');

    if (!isSent) {
      throw new Error(`Device [${deviceId}] is offline`);
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingDistanceRequests.delete(deviceId);
        reject(new Error('Timeout distance request'));
      }, 3000);

      this.pendingDistanceRequests.set(deviceId, (distance: number) => {
        clearTimeout(timeout);
        resolve(distance);
      });
    });
  }

  getConnectedDevices(): string[] {
    return Array.from(this.connectedDevices.keys());
  }

  async getFeederState(id: string, userId: string): Promise<FeederStateType> {
    const feeder = await this.prisma.feeder.findFirst({
      where: {
        id,
        userFeeders: {
          some: { userId },
        },
      },
      include: { feederCats: { include: { cat: true } } },
    });

    if (!feeder) {
      throw new Error(`Feeder [${id}] not found`);
    }

    return this.withLiveState(feeder);
  }

  async getFeedersStateExtended(userId: string): Promise<FeederStateType[]> {
    const feeders = await this.prisma.feeder.findMany({
      where: {
        userFeeders: {
          some: { userId },
        },
      },
      include: { feederCats: { include: { cat: true } } },
    });

    return Promise.all(feeders.map((feeder) => this.withLiveState(feeder)));
  }

  private async withLiveState(
    feeder: FeederWithCats,
  ): Promise<FeederStateType> {
    const deviceId = feeder.deviceId;
    const lastDistance = await this.requestDistance(deviceId).catch(() => null);

    const bleMac = feeder.feederCats[0]?.cat.bleMac;
    const targetMac = bleMac
      ? bleMac.trim().toLowerCase()
      : 'ff:ff:55:04:dc:bd';

    const bleState = this.bleState.get(targetMac) || {
      lastSeen: 0,
      rssi: null,
    };

    return {
      ...feeder,
      lastDistance,
      bleState,
      connectedDevices: this.getConnectedDevices(),
    };
  }

  sendCommandToDevice(
    deviceId: string,
    command: 'OPEN' | 'CLOSED' | 'GET_DISTANCE',
    catId?: string,
  ): boolean {
    const cleanDeviceId = deviceId.trim();
    const client = this.connectedDevices.get(cleanDeviceId);

    if (client && client.readyState === 1) {
      const payload = { command, catId };
      client.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }
}
