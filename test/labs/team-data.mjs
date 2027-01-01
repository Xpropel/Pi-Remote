// Synthetic rows shared by the isolated browser and service performance labs.
export const dimensions = { extraMembers: 1000, extraProjects: 240, active: 5000, completed: 50000, viewers: 12, fragments: 1500 }
export const stamp = n => n.toString(16).padStart(32, "0")

export function populate(db, projectId, threadId) {
  const { extraMembers, extraProjects, active, completed } = dimensions
  const now = Date.now()
  db.write(() => {
    const project = db.db.prepare("INSERT INTO projects(id,device,name,active,revision,host_hash) VALUES(?,?,?,1,1,?)")
    for (let i = 0; i < extraProjects; i++) {
      project.run(stamp(100000 + i), "Lab " + i, "Workspace " + i, stamp(300000 + i))
    }
    const grant = db.db.prepare("INSERT INTO grants(member,project,bits) VALUES(?,?,?)")
    const member = db.db.prepare("INSERT INTO members(id,name,login,role,active,revision,key_hash,created) VALUES(?,?,?,'member',1,1,?,?)")
    for (let i = 0; i < extraMembers; i++) {
      const id = stamp(1 + i)
      member.run(id, "User " + i, "user " + i, stamp(400000 + i), now + i)
      grant.run(id, projectId, 127)
      for (let j = 0; j < 20; j++) grant.run(id, stamp(100000 + ((i + j) % extraProjects)), 1)
    }
    const task = db.db.prepare(
      "INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,due,created,state) " +
      "VALUES(?,?,?,?,1,?,1,?,?,?,?,?)",
    )
    for (let i = 0; i < active + completed; i++) {
      const waiting = i < active
      task.run(stamp(500000 + i), "job-request-" + stamp(i + 1), stamp(i + 1), stamp(1 + i % extraMembers),
        projectId, threadId, waiting ? "prompt" : "", waiting && i % 3 === 1 ? now - 100 : null,
        now - (active + completed - i), waiting ? "queued" : "done")
    }
  })
}
