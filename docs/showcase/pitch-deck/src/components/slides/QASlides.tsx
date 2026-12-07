import React from 'react';

export const SlideQABackup: React.FC<{ slideId: string }> = ({ slideId }) => {
  if (slideId === 'qa-scaffold') {
    return (
      <div className="slide-stack" style={{ gap: '20px' }}>
        <div className="paper-card red" style={{ padding: '22px 26px' }}>
          <div className="paper-tag solid-red">直球结论（25s）</div>
          <div style={{ fontSize: '22px', fontWeight: 900, marginTop: '10px', lineHeight: 1.42 }}>
            教模型怎么写代码的脚手架会被拆，但「对客户与监管的责任边界」与「独立确定性验货账本」永远拆不掉。
          </div>
        </div>

        <div className="slide-grid-3">
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge red">01</span>
            <h3 className="card-title">不能既当运动员又当审计员</h3>
            <p className="card-desc">
              哪怕强到 AGI，在金融、医疗与政企合规下，概率黑盒自己写脚本、自己改表、自己宣布“没算错”在责任链里绝不成立。
            </p>
          </div>
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge red">02</span>
            <h3 className="card-title">SQL 0 报错 ≠ 业务口径对</h3>
            <p className="card-desc">
              《第三产业》混口径求和、《上市企业》81.8% 跨列矛盾都是合法表结构下的静默翻车，必须由确定性约束函数先验货。
            </p>
          </div>
          <div className="paper-card teal card-col" style={{ padding: '22px' }}>
            <span className="step-badge teal">03</span>
            <h3 className="card-title">原生只读视图挡不住穿透</h3>
            <p className="card-desc">
              普通数据库开只读仍可被文件函数读取宿主机盘或强制转数字探测文本；五道关白名单与引擎硬锁从执行层全封死。
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (slideId === 'qa-privacy') {
    return (
      <div className="slide-stack" style={{ gap: '20px' }}>
        <div className="paper-card violet" style={{ padding: '22px 26px' }}>
          <div className="paper-tag violet">直球结论（25s）</div>
          <div style={{ fontSize: '22px', fontWeight: 900, marginTop: '10px', lineHeight: 1.42 }}>
            默认纯离线零出网；既靠强校验位与 37MB 模型拦住长文本泄漏，又靠可关联假名与局部掩码保住 97.5%–100% 业务可用字段。
          </div>
        </div>

        <div className="slide-grid-3">
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge violet">01</span>
            <h3 className="card-title">不一刀切打星号，保住关联统计</h3>
            <p className="card-desc">
              需要跨表统计时改用无反表确定性假名或保留前 6 位区划/号段的局部掩码，精准识别源表已打码列避免二次损伤。
            </p>
          </div>
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge violet">02</span>
            <h3 className="card-title">上下文消歧，不误杀专利与编码</h3>
            <p className="card-desc">
              精准放行 11 位订单号、证书与招标编码，37MB 纯离线模型在 1,200 格专利阴性对照中保持 0 误报，58 表 3 轮红队 0 高敏漏出。
            </p>
          </div>
          <div className="paper-card amber card-col" style={{ padding: '22px' }}>
            <span className="step-badge amber">03</span>
            <h3 className="card-title">明确边界，不替代律所下结论</h3>
            <p className="card-desc">
              工程检测负责风险提示与外发留痕底稿（外发全量落盘可查），绝不替代《个保法》下的合规审查与授权要件。
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (slideId === 'qa-hash') {
    return (
      <div className="slide-stack" style={{ gap: '20px' }}>
        <div className="paper-card teal" style={{ padding: '22px 26px' }}>
          <div className="paper-tag solid-teal">直球结论（25s）</div>
          <div style={{ fontSize: '22px', fontWeight: 900, marginTop: '10px', lineHeight: 1.42 }}>
            严格限定为“防过闸后单点无感篡改”，第 1 周补外部只追加时间戳锚定；含原表镜像的容器锁死本机，对外仅发零原行凭单。
          </div>
        </div>

        <div className="slide-grid-3">
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge teal">01</span>
            <h3 className="card-title">严守威胁模型，不夸大证明力</h3>
            <p className="card-desc">
              绝不吹成“防源头造假或防内鬼重算整库”的零知识证明；把链头摘要接入外部时间戳账本是赛后第 1 周第一优先项。
            </p>
          </div>
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge teal">02</span>
            <h3 className="card-title">原库锁死本机 + 审计摘要脱敏</h3>
            <p className="card-desc">
              含原始快照的数据库文件绝不裸发外部；审计日志里的敏感列变更摘要同步覆盖掩码，堵住侧信道反查。
            </p>
          </div>
          <div className="paper-card card-col" style={{ padding: '22px' }}>
            <span className="step-badge teal">03</span>
            <h3 className="card-title">把独立复验的选择权交给第三方</h3>
            <p className="card-desc">
              对外交检只发 46.8 KB 零外链 <code className="inline-code">replay.html</code> 与摘要凭单，第三方拔掉网线双击就能独立重算核对。
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="slide-stack" style={{ gap: '20px' }}>
      <div className="paper-card amber" style={{ padding: '22px 26px' }}>
        <div className="paper-tag amber">直球结论（25s）</div>
        <div style={{ fontSize: '22px', fontWeight: 900, marginTop: '10px', lineHeight: 1.42 }}>
          把高自由度问答收窄为 5 类封闭规则模板后，8B–30B 量化模型全部拿到 15/15 持平云端；垂直微调 7B 反而坏掉了通用协议。
        </div>
      </div>

      <div className="slide-grid-3">
        <div className="paper-card card-col" style={{ padding: '22px' }}>
          <span className="step-badge amber">01</span>
          <h3 className="card-title">分清任务难度，不搞一刀切选型</h3>
          <p className="card-desc">
            多轮写查询深排障靠强模型（脱敏云端 7/7 对本地 30B 3/7）；而人话编入 5 类封闭规则，三档小模型全部 15/15，72 列宽表亦全过。
          </p>
        </div>
        <div className="paper-card card-col" style={{ padding: '22px' }}>
          <span className="step-badge amber">02</span>
          <h3 className="card-title">垂域微调反而破坏工具遵循</h3>
          <p className="card-desc">
            同口径重评 4 款 SQL/法律/金融微调 7B 模型：两款直接丧失工具调用能力、金融款格式输出崩坏仅 1/6，证明通用基座更稳。
          </p>
        </div>
        <div className="paper-card teal card-col" style={{ padding: '22px' }}>
          <span className="step-badge teal">03</span>
          <h3 className="card-title">24G 单卡够用 + 目录全员增益</h3>
          <p className="card-desc">
            30B MoE 4-bit 量化权重仅占 15.68 GiB 可装入单张 24G 卡；注入干净官方字段目录后，7/7 成对模型一致正增长。
          </p>
        </div>
      </div>
    </div>
  );
};
