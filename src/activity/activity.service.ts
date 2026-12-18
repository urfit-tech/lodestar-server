import { Injectable } from '@nestjs/common';
import { ActivityInfrastructure } from './activity.infra';
import { InjectEntityManager } from '@nestjs/typeorm';
import { EntityManager } from 'typeorm';
import { Activity } from './entity/Activity';
import { ActivitySessionTicketEnrollmentCount } from './view_entity/ActivitySessionTicketEnrollmentCount';
import {
  ActivityCollectionDTO,
  ActivityDto,
  ActivityParticipantResponse,
  FetchActivitiesResponseDto,
} from './dto/activity.dto';

// The caller of the public activity endpoint, as proven by its token.
export interface ActivityViewer {
  memberId: string;
  // App owner or ACTIVITY_ADMIN of the token's app.
  isManager: boolean;
}

@Injectable()
export class ActivityService {
  constructor(
    @InjectEntityManager() private readonly entityManager: EntityManager,
    private readonly activityInfra: ActivityInfrastructure,
  ) {}

  async getActivityCollection(activityCollectionDto: ActivityCollectionDTO): Promise<FetchActivitiesResponseDto> {
    const appId = activityCollectionDto.basicCondition.appId;
    const logPrefix = `Get Activities By App host ${appId}`;

    console.log('activityCollectionDto', activityCollectionDto.basicCondition);
    console.time(logPrefix);

    const [activities, totalCount] = await this.getActivities(activityCollectionDto);
    const activityIds = activities.map(activity => activity.id);

    const [activityDurations, sessionTypes, participantsCounts] = await Promise.all([
      this.getActivityDurations(activityCollectionDto, activityIds),
      this.getSessionTypes(activityIds),
      this.getParticipantsCounts(activityIds),
    ]);

    const activityDtos = this.mapActivitiesToDtos(activities, activityDurations, sessionTypes, participantsCounts);

    console.timeEnd(logPrefix);

    const res = new FetchActivitiesResponseDto();
    res.activities = activityDtos;
    res.totalCount = totalCount;

    return res;
  }

  /**
   * Activity page data, or null when the activity is missing or hidden from this caller.
   * `viewer` is set only when the request carried a verified token; `memberId` then came from that token
   * (see ActivityController). Without a viewer, `memberId` is an unverified query value: its enrollment still
   * fills orderId for the deployed storefront, but it never unlocks a hidden activity or an online link.
   */
  public async getActivityByMemberId(
    activityId: string,
    memberId?: string,
    includeDeleted?: boolean,
    appId?: string,
    viewer?: ActivityViewer,
  ) {
    const activity = await this.activityInfra.getPublishedActivity(this.entityManager, activityId, appId);
    if (!activity?.id) {
      return null;
    }
    // Anonymous callers get no enrollment data.
    const activityTickets = memberId
      ? await this.activityInfra.getActivityTicketEnrollment(activityId, memberId, this.entityManager)
      : [];
    // Rows of the member's other activity orders come back with a null activityTicketId.
    const verifiedEnrollments = viewer ? activityTickets.filter(ticket => ticket.activityTicketId) : [];
    const canManage = !!viewer && (viewer.isManager || (!!viewer.memberId && viewer.memberId === activity.organizerId));

    const isHidden = !activity.publishedAt || !!activity.deletedAt;
    if (isHidden && !canManage && verifiedEnrollments.length === 0) {
      return null;
    }

    // A session can sit in several tickets; the storefront shows its link when any of them is enrolled.
    const linkedSessionIds = new Set<string>(
      verifiedEnrollments.flatMap(ticket => (ticket.activitySession || []).map(session => session?.id)).filter(Boolean),
    );

    const participants = await this.activityInfra.getActivityTicketEnrollmentCount(activityId, this.entityManager);

    return {
      ...activity,
      activityTickets: activity.activityTickets
        ?.filter(ticket => ticket.isPublished && (includeDeleted || ticket.deletedAt === null))
        ?.sort((a, b) => a.endedAt - b.endedAt)
        .map(ticket => {
          const enrolledTicket = activityTickets.find(t => t.activityTicketId === ticket.id);
          const enrolledParticipants = participants.find(t => t.activityTicketId === ticket.id);
          return {
            ...ticket,
            price: Number(ticket.price),
            participants: enrolledParticipants?.participants || 0,
            orderId: enrolledTicket?.orderId || null,
            orderProductId: enrolledTicket?.orderProductId || null,
            activitySessionTickets: ticket.activitySessionTickets
              .sort((a, b) => a.activitySession.startedAt - b.activitySession.startedAt)
              .map(st => {
                const attended = !!enrolledTicket?.activitySession?.find(s => s.id === st.activitySession.id)?.attended;
                const onlineLink =
                  canManage || linkedSessionIds.has(st.activitySession.id) ? st.activitySession.onlineLink : null;
                return { ...st, activitySession: { ...st.activitySession, attended, onlineLink } };
              }),
          };
        }),
    };
  }

  public async getAllActivityTicketEnrollment(memberId: string, appId?: string) {
    return await this.activityInfra.getAllActivityTicketEnrollment(memberId, this.entityManager, appId);
  }

  public async getActivityParticipants(activityId: string): Promise<ActivityParticipantResponse> {
    return await this.activityInfra.getActivityParticipants(activityId, this.entityManager);
  }

  private async getActivities(dto: ActivityCollectionDTO): Promise<[Activity[], number]> {
    return this.activityInfra.getByApp(
      this.entityManager,
      dto.basicCondition.appId,
      dto.limit,
      dto.offset,
      dto.categoryId,
      dto.basicCondition.scenario,
      dto.basicCondition.organizerId,
    );
  }

  private async getActivityDurations(dto: ActivityCollectionDTO, activityIds: string[]) {
    return this.activityInfra.getActivityDurationsByActivityIds(
      this.entityManager,
      dto.basicCondition.appId,
      activityIds,
    );
  }

  private async getSessionTypes(activityIds: string[]) {
    return this.activityInfra.getActivitySessionTypesByActivityIds(this.entityManager, activityIds);
  }

  private async getParticipantsCounts(activityIds: string[]) {
    return this.activityInfra.getActivityParticipantsByActivityIds(this.entityManager, activityIds);
  }

  private mapActivitiesToDtos(
    activities: Activity[],
    activityDurations: Map<string, any>,
    sessionTypes: Map<string, any>,
    participantsCounts: Map<string, ActivitySessionTicketEnrollmentCount[]>,
  ): ActivityDto[] {
    return activities.map(activity => {
      const activityDuration = activityDurations.get(activity.id);
      const sessionType = sessionTypes.get(activity.id);
      const sessionTicketEnrollmentCounts = participantsCounts.get(activity.id) || [];

      const { totalOnlineCount, totalOfflineCount } = sessionTicketEnrollmentCounts.reduce(
        (acc, count) => {
          acc.totalOnlineCount += Number(count.activityOnlineSessionTicketCount);
          acc.totalOfflineCount += Number(count.activityOfflineSessionTicketCount);
          return acc;
        },
        { totalOnlineCount: 0, totalOfflineCount: 0 },
      );

      return new ActivityDto({
        id: activity.id,
        startedAt: activityDuration?.startedAt,
        endedAt: activityDuration?.endedAt,
        coverUrl: activity.coverUrl,
        isPrivate: activity.isPrivate,
        includeSessionTypes: sessionType || [],
        publishedAt: activity.publishedAt,
        title: activity.title,
        createdAt: activity.createdAt,
        participantsCount: {
          online: totalOnlineCount,
          offline: totalOfflineCount,
        },
      });
    });
  }
}
