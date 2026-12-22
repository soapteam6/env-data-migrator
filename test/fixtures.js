// Two deliberately mismatched environments, used by the tests and by demo mode.
export const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const STATE = [[0, 'Active'], [1, 'Inactive']];
const STATUS = [[1, 'Active', 0], [2, 'Inactive', 1]];
const user = { set: 'systemusers', pk: 'systemuserid', name: 'fullname', cols: { fullname: { t: 'String', max: 200 }, domainname: { t: 'String', max: 200 } } };
const team = { set: 'teams', pk: 'teamid', name: 'name', cols: { name: { t: 'String', max: 200 } } };
const contactCols = extra => ({
  fullname: { t: 'String', max: 200 }, emailaddress1: { t: 'String', max: 100 },
  parentcustomerid: { t: 'Customer', targets: ['account', 'contact'] }, ...extra,
});

export const sourceSchema = () => ({
  systemuser: structuredClone(user), team: structuredClone(team),
  account: { set: 'accounts', pk: 'accountid', name: 'name', cols: {
    name: { t: 'String', max: 200 }, notes: { t: 'Memo', max: 2000 }, employees: { t: 'Integer', min: 0, maxv: 1000000 },
    score: { t: 'Decimal' }, revenue: { t: 'Money' }, vip: { t: 'Boolean' },
    industry: { t: 'Picklist', options: [[1, 'Tech'], [2, 'Retail'], [3, 'Other']] },
    opened: { t: 'DateTime' }, legacyref: { t: 'String', max: 50 },
    parentaccountid: { t: 'Lookup', targets: ['account'] }, primarycontactid: { t: 'Lookup', targets: ['contact'] },
    ownerid: { t: 'Owner', targets: ['systemuser', 'team'] },
    statecode: { t: 'State', options: STATE }, statuscode: { t: 'Status', options: STATUS },
    createdon: { t: 'DateTime', create: false, update: false },
  } },
  contact: { set: 'contacts', pk: 'contactid', name: 'fullname', cols: contactCols({}) },
});

export const destSchema = () => ({
  systemuser: structuredClone(user), team: structuredClone(team),
  account: { set: 'accounts', pk: 'accountid', name: 'name', cols: {
    name: { t: 'String', max: 20 }, notes: { t: 'String', max: 30 }, employees: { t: 'Integer', min: 0, maxv: 1000 },
    score: { t: 'Integer' }, revenue: { t: 'Money' }, vip: { t: 'Picklist', options: [[10, 'Yes'], [20, 'No']] },
    industry: { t: 'Picklist', options: [[100, 'Tech'], [200, 'Retail']] },
    opened: { t: 'DateTime', behavior: 'DateOnly' }, legacyref: { t: 'DateTime' }, sourceid: { t: 'String', max: 40 },
    parentaccountid: { t: 'Lookup', targets: ['account'] }, primarycontactid: { t: 'Lookup', targets: ['contact'] },
    ownerid: { t: 'Owner', targets: ['systemuser', 'team'] },
    statecode: { t: 'State', options: STATE }, statuscode: { t: 'Status', options: STATUS },
    createdon: { t: 'DateTime', create: false, update: false }, overriddencreatedon: { t: 'DateTime', update: false },
    total: { t: 'Money', sourceType: 1 },
  } },
  contact: { set: 'contacts', pk: 'contactid', name: 'fullname', cols: contactCols({}) },
});

export const sourceRows = () => ({
  systemuser: [{ systemuserid: id(901), fullname: 'Ana Ruiz', domainname: 'ana@contoso.com' }, { systemuserid: id(902), fullname: 'Gone Person', domainname: 'gone@contoso.com' }],
  team: [],
  account: [
    // Child comes before its parent on purpose.
    { accountid: id(1), name: 'Child Co', employees: 10, score: 4.6, revenue: 1500.5, vip: true, industry: 1, opened: '2024-03-05T23:30:00Z', legacyref: '2020-01-02',
      parentaccountid: ['account', id(2)], primarycontactid: ['contact', id(11)], ownerid: ['systemuser', id(901)], statecode: 0, statuscode: 1, createdon: '2019-05-05T10:00:00Z' },
    { accountid: id(2), name: 'A parent company with a very long name', notes: 'x'.repeat(80), employees: 50000, score: 7, vip: false, industry: 3, opened: '2023-01-01T00:00:00Z', legacyref: 'not a date',
      ownerid: ['systemuser', id(902)], statecode: 1, statuscode: 2, createdon: '2018-01-01T00:00:00Z' },
    { accountid: id(3), name: "O'Brien & Sons", employees: 5, industry: 2, ownerid: ['systemuser', id(901)], statecode: 0, statuscode: 1, createdon: '2021-01-01T00:00:00Z' },
  ],
  contact: [
    { contactid: id(11), fullname: 'Pat Lee', emailaddress1: 'pat@example.com', parentcustomerid: ['account', id(1)] },
    { contactid: id(12), fullname: 'Sam Roe', emailaddress1: 'sam@example.com', parentcustomerid: ['contact', id(11)] },
  ],
});

export const destRows = () => ({
  systemuser: [{ systemuserid: id(701), fullname: 'Ana Ruiz', domainname: 'ANA@contoso.com' }],
  team: [], account: [],
  contact: [{ contactid: id(55), fullname: 'Sam R. (old)', emailaddress1: 'sam@example.com' }],
});

