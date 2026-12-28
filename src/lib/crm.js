// The only file that knows how each CRM stores a lead. Adding a CRM means adding one object here.

const CRM = {
  hubspot: {
    find(lead, config) {
      if (lead.crm_id) return null;
      const groups = [];
      const eq = (propertyName, value) => groups.push({ filters: [{ propertyName, operator: 'EQ', value }] });
      if (lead.email) eq('email', lead.email);
      if (lead.phone) {
        eq('phone', lead.phone);
        eq('mobilephone', lead.phone);
        // HubSpot's own normalised number: finds contacts typed in by hand in another format.
        eq('hs_searchable_calculated_phone_number', lead.phone.slice(1 + config.phone_country_code.length));
      }
      if (!groups.length) return null;
      return { service: 'hubspot', method: 'POST', path: '/crm/v3/objects/contacts/search', body: { filterGroups: groups, limit: 1, properties: ['email'] }, repeatable: true };
    },
    foundId: (data) => (data && data.results && data.results[0] && data.results[0].id) || '',
    fields(lead, config, qualified) {
      const parts = String(lead.name || '').trim().split(/\s+/);
      const owner = ownerByName(config, lead.owner);
      const all = {
        email: lead.email, phone: lead.phone, firstname: parts[0], lastname: parts.slice(1).join(' '),
        leadflow_source: lead.source, leadflow_message: lead.message, leadflow_status: qualified ? lead.status : 'unqualified',
      };
      if (qualified) Object.assign(all, {
        leadflow_category: lead.category, leadflow_score: String(lead.score), leadflow_reason: lead.reason, leadflow_owner: lead.owner,
        hubspot_owner_id: owner && owner.hubspot_owner_id,
      });
      // Never blank out something the CRM already knows.
      return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    },
    write(lead, config, qualified, id) {
      const properties = this.fields(lead, config, qualified);
      return id
        ? { service: 'hubspot', method: 'PATCH', path: '/crm/v3/objects/contacts/' + id, body: { properties }, repeatable: true }
        : { service: 'hubspot', method: 'POST', path: '/crm/v3/objects/contacts', body: { properties }, repeatable: Boolean(lead.email) };
    },
    /** HubSpot refuses a second contact with the same email and names the one that exists. */
    conflictId(response) {
      const match = response.status === 409 && /Existing ID:\s*(\d+)/i.exec(JSON.stringify(response.data));
      return match ? match[1] : '';
    },
    writtenId: (response, id) => String((response.data && response.data.id) || id || ''),
    link: (id, config) => `https://app.hubspot.com/contacts/${config.hubspot.portal_id}/record/0-1/${id}`,
    activity: (lead) => ({
      service: 'hubspot', method: 'POST', path: '/crm/v3/objects/contacts/search', repeatable: true,
      body: { filterGroups: [{ filters: [{ propertyName: 'hs_object_id', operator: 'EQ', value: lead.crm_id }] }], limit: 1, properties: ['notes_last_updated'] },
    }),
    hasActivity(data, since) {
      const found = data && data.results && data.results[0];
      return Boolean(found && found.properties.notes_last_updated && Date.parse(found.properties.notes_last_updated) > Date.parse(since));
    },
    ping: () => ({ service: 'hubspot', method: 'POST', path: '/crm/v3/objects/contacts/search', body: { limit: 1, filterGroups: [] }, repeatable: true }),
  },

  dynamics: {
    find(lead) {
      if (lead.crm_id) return null;
      const quote = (v) => "'" + String(v).replace(/'/g, "''") + "'";
      const tests = [];
      if (lead.email) tests.push('emailaddress1 eq ' + quote(lead.email));
      if (lead.phone) tests.push('mobilephone eq ' + quote(lead.phone), 'telephone1 eq ' + quote(lead.phone));
      if (!tests.length) return null;
      return { service: 'dynamics', method: 'GET', path: '/api/data/v9.2/leads?$select=leadid&$top=1&$orderby=createdon%20asc&$filter=' + encodeURIComponent(tests.join(' or ')), repeatable: true };
    },
    foundId: (data) => (data && data.value && data.value[0] && data.value[0].leadid) || '',
    fields(lead, config, qualified) {
      const parts = String(lead.name || '').trim().split(/\s+/);
      const owner = ownerByName(config, lead.owner);
      const all = {
        firstname: parts[0].slice(0, 50), lastname: (parts.slice(1).join(' ') || (parts[0] ? '-' : 'Unknown')).slice(0, 50),
        emailaddress1: lead.email, mobilephone: lead.phone,
        subject: (qualified ? `[${lead.category} ${lead.score}/100] ` : '[unqualified] ') + (lead.summary || `Enquiry from ${lead.source}`),
        description: [qualified ? `Why: ${lead.reason}` : '', qualified && lead.owner ? `Owner: ${lead.owner}` : '', `Source: ${lead.source}`, `LeadFlow id: ${lead.lead_id}`, '', lead.message].filter((l, i) => l || i > 3).join('\n'),
      };
      if (qualified) {
        all.leadqualitycode = lead.score >= config.alert_min_score ? 1 : lead.score >= 40 ? 2 : 3;
        if (owner && owner.dynamics_user_id) all['ownerid@odata.bind'] = `/systemusers(${owner.dynamics_user_id})`;
      }
      return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined && v !== ''));
    },
    write(lead, config, qualified, id) {
      // PATCH to a known id creates or updates. Using our own lead id makes a repeated create harmless.
      return { service: 'dynamics', method: 'PATCH', path: `/api/data/v9.2/leads(${id || lead.lead_id})`, body: this.fields(lead, config, qualified), repeatable: true };
    },
    conflictId: () => '',
    writtenId: (response, id, lead) => id || lead.lead_id,
    link: (id, config) => `${config.services.dynamics}/main.aspx?pagetype=entityrecord&etn=lead&id=${id}`,
    activity: (lead) => ({
      service: 'dynamics', method: 'GET', repeatable: true,
      path: '/api/data/v9.2/activitypointers?$select=activityid&$top=1&$filter=' + encodeURIComponent(`_regardingobjectid_value eq ${lead.crm_id} and createdon gt ${lead.qualified_at}`),
    }),
    hasActivity: (data) => Boolean(data && data.value && data.value.length),
    ping: () => ({ service: 'dynamics', method: 'GET', path: '/api/data/v9.2/WhoAmI', repeatable: true }),
  },
};
