import { oidcService } from './base.js'

/** Amazon Cognito user pool (https://docs.aws.amazon.com/cognito/latest/developerguide/federation-endpoints.html): groups in `cognito:groups`. */
export const cognito = oidcService({
  type: 'cognito',
  issuer: (p) => `https://cognito-idp.${p['region']}.amazonaws.com/${p['userPoolId']}`,
})
