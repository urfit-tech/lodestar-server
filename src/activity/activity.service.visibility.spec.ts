import { ActivityService, ActivityViewer } from './activity.service';

// Ticket A holds sessions S1 + S2, ticket B holds S2 + S3. Every session has an online link.
const buildActivity = (overrides: Record<string, any> = {}) => ({
  id: 'activity1',
  organizerId: 'organizer',
  publishedAt: new Date('2020-01-01T00:00:00Z'),
  deletedAt: null,
  activityTickets: [
    {
      id: 'ticketA',
      isPublished: true,
      deletedAt: null,
      endedAt: 1,
      price: '100',
      activitySessionTickets: [
        { id: 'stA1', activitySession: { id: 'S1', startedAt: 1, onlineLink: 'https://meet.example/S1' } },
        { id: 'stA2', activitySession: { id: 'S2', startedAt: 2, onlineLink: 'https://meet.example/S2' } },
      ],
    },
    {
      id: 'ticketB',
      isPublished: true,
      deletedAt: null,
      endedAt: 2,
      price: '200',
      activitySessionTickets: [
        { id: 'stB2', activitySession: { id: 'S2', startedAt: 2, onlineLink: 'https://meet.example/S2' } },
        { id: 'stB3', activitySession: { id: 'S3', startedAt: 3, onlineLink: 'https://meet.example/S3' } },
      ],
    },
  ],
  ...overrides,
});

// getActivityTicketEnrollment rows: one per delivered ActivityTicket order product of the member;
// orders for other activities' tickets come back with a null activityTicketId.
const enrolledInTicketA = [
  {
    activityTicketId: 'ticketA',
    orderId: 'order1',
    orderProductId: 'op1',
    activitySession: [
      { id: 'S1', attended: false },
      { id: 'S2', attended: false },
    ],
  },
];
const enrolledElsewhereOnly = [
  {
    activityTicketId: null,
    orderId: 'order9',
    orderProductId: 'op9',
    activitySession: [{ id: null, attended: false }],
  },
];

const buildService = (activity: any, enrollments: any[] = []) => {
  const activityInfra = {
    getPublishedActivity: jest.fn().mockResolvedValue(activity),
    getActivityTicketEnrollment: jest.fn().mockResolvedValue(enrollments),
    getActivityTicketEnrollmentCount: jest.fn().mockResolvedValue([]),
  };
  return new ActivityService({} as any, activityInfra as any);
};

const linksOf = (result: any) =>
  Object.fromEntries(
    result.activityTickets.flatMap(ticket =>
      ticket.activitySessionTickets.map(st => [st.id, st.activitySession.onlineLink]),
    ),
  );

const member = (memberId: string, isManager = false): ActivityViewer => ({ memberId, isManager });

describe('ActivityService.getActivityByMemberId visibility', () => {
  const unpublished = buildActivity({ publishedAt: null });
  const deleted = buildActivity({ deletedAt: new Date('2020-02-01T00:00:00Z') });

  it('returns null for a missing activity', async () => {
    // convertObjectKeysToCamelCase(null) gives {}
    expect(await buildService({}).getActivityByMemberId('nope', undefined, false, 'appA')).toBeNull();
  });

  it('hides an unpublished or deleted activity from a visitor without a token', async () => {
    expect(await buildService(unpublished).getActivityByMemberId('activity1', undefined, false, 'appA')).toBeNull();
    expect(await buildService(deleted).getActivityByMemberId('activity1', undefined, false, 'appA')).toBeNull();
  });

  it('does not let an unverified ?memberId unlock a hidden activity, even an enrolled one', async () => {
    const service = buildService(unpublished, enrolledInTicketA);
    expect(await service.getActivityByMemberId('activity1', 'buyer', false, 'appA')).toBeNull();
  });

  it('hides an unpublished activity from a logged-in member who holds no ticket for it', async () => {
    const service = buildService(unpublished, enrolledElsewhereOnly);
    expect(await service.getActivityByMemberId('activity1', 'someone', false, 'appA', member('someone'))).toBeNull();
  });

  it('shows an unpublished or deleted activity to a manager, its organizer and a ticket holder', async () => {
    const asManager = await buildService(unpublished).getActivityByMemberId(
      'activity1',
      'admin',
      false,
      'appA',
      member('admin', true),
    );
    const asOrganizer = await buildService(deleted).getActivityByMemberId(
      'activity1',
      'organizer',
      false,
      'appA',
      member('organizer'),
    );
    const asBuyer = await buildService(unpublished, enrolledInTicketA).getActivityByMemberId(
      'activity1',
      'buyer',
      false,
      'appA',
      member('buyer'),
    );
    expect([asManager?.id, asOrganizer?.id, asBuyer?.id]).toEqual(['activity1', 'activity1', 'activity1']);
  });

  it('gives a visitor without a token no online links', async () => {
    const result = await buildService(buildActivity()).getActivityByMemberId('activity1', undefined, false, 'appA');
    expect(linksOf(result)).toEqual({ stA1: null, stA2: null, stB2: null, stB3: null });
  });

  it('keeps orderId for an unverified ?memberId (deployed storefront) but gives it no links', async () => {
    const result = await buildService(buildActivity(), enrolledInTicketA).getActivityByMemberId(
      'activity1',
      'buyer',
      false,
      'appA',
    );
    expect(result.activityTickets.find(ticket => ticket.id === 'ticketA')).toMatchObject({ orderId: 'order1' });
    expect(linksOf(result)).toEqual({ stA1: null, stA2: null, stB2: null, stB3: null });
  });

  it("gives a ticket holder the links of their ticket's sessions only, wherever the session appears", async () => {
    const result = await buildService(buildActivity(), enrolledInTicketA).getActivityByMemberId(
      'activity1',
      'buyer',
      false,
      'appA',
      member('buyer'),
    );
    expect(linksOf(result)).toEqual({
      stA1: 'https://meet.example/S1',
      stA2: 'https://meet.example/S2',
      stB2: 'https://meet.example/S2',
      stB3: null,
    });
  });

  it('gives a logged-in member without a ticket no links', async () => {
    const result = await buildService(buildActivity(), enrolledElsewhereOnly).getActivityByMemberId(
      'activity1',
      'someone',
      false,
      'appA',
      member('someone'),
    );
    expect(linksOf(result)).toEqual({ stA1: null, stA2: null, stB2: null, stB3: null });
  });

  it('gives a manager and the organizer every link', async () => {
    const asManager = await buildService(buildActivity()).getActivityByMemberId(
      'activity1',
      'admin',
      false,
      'appA',
      member('admin', true),
    );
    const asOrganizer = await buildService(buildActivity()).getActivityByMemberId(
      'activity1',
      'organizer',
      false,
      'appA',
      member('organizer'),
    );
    const all = {
      stA1: 'https://meet.example/S1',
      stA2: 'https://meet.example/S2',
      stB2: 'https://meet.example/S2',
      stB3: 'https://meet.example/S3',
    };
    expect(linksOf(asManager)).toEqual(all);
    expect(linksOf(asOrganizer)).toEqual(all);
  });

  it('does not treat a token without a member id as the organizer', async () => {
    // e.g. a client-credentials token; guards against an activity read without organizerId
    const noOrganizer = buildActivity({ publishedAt: null, organizerId: undefined });
    const viewer = { memberId: undefined, isManager: false } as unknown as ActivityViewer;
    expect(
      await buildService(noOrganizer).getActivityByMemberId('activity1', undefined, false, 'appA', viewer),
    ).toBeNull();
    const published = await buildService(buildActivity({ organizerId: undefined })).getActivityByMemberId(
      'activity1',
      undefined,
      false,
      'appA',
      viewer,
    );
    expect(Object.values(linksOf(published)).every(link => link === null)).toBe(true);
  });
});
