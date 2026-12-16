export type Article = {
  id: string;
  company: string;
  title: string;
  url: string;
  date: string;
  excerpt: string;
  readMins?: number;
  hnPoints?: number;
  tags?: string[];
  short?: {
    tldr: string[];
    idea: string;
    tags: string[];
    topicTags?: string[];
    wowNumber?: string;
    verdict?: { choice: string; tradeoff: string; counterArgument: string };
    steal?: string;
    plain?: string;
    model: string;
    v: number;
    thin?: boolean;
    tries?: number;
  };
};
