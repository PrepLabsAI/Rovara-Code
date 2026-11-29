import { expect, it, vi } from "vitest";
import { IMPLICIT_COMPANY_ID, companyScoped } from "@agentx/contracts";
import { identityHarness, OIDC_ISSUER } from "../support/developer-fakes.js";
import { CompanySignInStore } from "../../packages/broker/src/developer/company-membership.js";
import { signinCompanyWorld } from "../support/signin-company-world.js";
import { InstallCompanyStore } from "../../packages/broker/src/developer/install-company.js";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";

const INSTALL = "org_" + "i".repeat(20);

// #1650: the install's own company (no issuer of its own) is signed into by the install's OIDC alone: no company resolver is ever asked, even with issuer rows under the placeholder and another company.
it.each(["on", "off", "cutoff"])("independent install policy=%s ignores all company resolvers", async (policy) => {
 const h = identityHarness({oidc:{}, oidcUsers:[{sub:"person", email:"shared@example.test",email_verified:true}]});
 const company = new CompanySignInStore({documentClient:h.db,tableName:"signin",stateTableName: "State", now:h.now}); h.deps.company=company;
 h.deps.installCompany = new InstallCompanyStore({ company, documentClient: h.db, tableName: "signin", now: h.now, newCompanyId: () => INSTALL });
 await h.deps.installCompany.ensure({ name: "Install" });
 const resolver=vi.fn(async()=>({provider:h.deps.providers.oidc!,issuer:OIDC_ISSUER,since:0})); h.deps.companyIssuer=resolver;
 for(const id of [IMPLICIT_COMPANY_ID,COMPANY_A.orgId]) h.db.set({pk:companyScoped(id,"SIGNIN_ISSUER"),sk:"OIDC",entityType:"COMPANY_SIGNIN_ISSUER",issuer:OIDC_ISSUER,clientId:"other-company-client",displayName:"Other",requiredValues:[],enabled:true,enabledSince:0});
 const first=await h.signIn("oidc","person");
 const signed=await h.exchange(first.searchParams.get("code")!);expect(signed.status).toBe(200);
 const second=await h.signIn("oidc","person");
 if(policy==="off"){delete h.deps.config.oidc;delete h.deps.providers.oidc;}
 if(policy==="cutoff")h.deps.config.oidc!.since=h.now()/1000+10;
 expect((await h.exchange(second.searchParams.get("code")!)).status).toBe(policy==="off"?400:200);
 expect((await h.refresh(signed.body.refresh_token as string)).status).toBe(policy==="on"?200:400);
 expect(resolver).not.toHaveBeenCalled();
});

it.each(["missing","malformed"])("independent code AND refresh refuse live membership %s", async damage=>{
 const h=signinCompanyWorld();await h.create(COMPANY_A.orgId);
 const first=await h.signInCompany(COMPANY_A.orgId);const signed=await h.exchange(new URL(first.headers.location!).searchParams.get("code")!);expect(signed.status).toBe(200);
 const second=await h.signInCompany(COMPANY_A.orgId);const code=new URL(second.headers.location!).searchParams.get("code")!;
 const member=h.db.find(r=>r.entityType==="COMPANY_MEMBERSHIP")[0]!;
 if(damage==="missing")h.db.delete(member.pk as string,member.sk as string);
 if(damage==="revoked")h.db.set({...member,revokedAt:new Date(h.now()).toISOString()});
 if(damage==="malformed")h.db.set({...member,companyId:"bad-company"});
 if(damage==="moved")h.db.set({...member,companyId:COMPANY_B.orgId});
 if(damage==="read")vi.spyOn(h.company,"membership").mockRejectedValue(new Error("private-canary"));
 const ended={status:400,body:{error:"invalid_grant",error_description:"your Rovara sign-in has ended; start signing in again"}};
 expect(await h.exchange(code)).toEqual(ended);expect(await h.refresh(signed.body.refresh_token as string)).toEqual(ended);
});
